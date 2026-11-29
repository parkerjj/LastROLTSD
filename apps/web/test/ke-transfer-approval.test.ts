import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthApi } from "../src/auth/api";
import { AuthStore } from "../src/auth/store";
import type { AuthSessionResponse } from "../src/auth/types";
import { mountKePage } from "../src/ke-page";

const REQUESTS_PATH = "/api/v1/ke/character-transfer-requests";
const FIRST_REQUEST = {
  id: 18,
  aid: 10,
  cid: 50,
  nid: 5,
  char_name: "雾林巡守",
  created_at: 1800000,
  target_user: { id: "owner-4182", display_name: "海风商行" },
};
const SECOND_REQUEST = {
  id: 24,
  aid: 10,
  cid: 50,
  nid: 3,
  char_name: "晨钟铃音",
  created_at: 1810000,
  target_user: { id: "owner-9071", display_name: "北门<strong>交易所</strong>" },
};
const ROSTER = [FIRST_REQUEST, SECOND_REQUEST].map(({ aid, cid, nid, char_name }) => ({
  aid,
  cid,
  nid,
  char_name,
  job_id: null,
  map_name: null,
  last_seen_at: 1800000,
}));

function session(id: string, displayName: string): AuthSessionResponse {
  return {
    user: {
      id, display_name: displayName, email: `${id}@example.test`, status: "ACTIVE",
      permission_level: 1, email_verified_at: 1700000, created_at: 1600000,
      has_avatar: false, avatar_version: 0, avatar_url: "",
    },
    expires_at: 2000000,
    csrf_token: `session-${id}`,
    mail_availability: null,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

let cleanupWorkbench: (() => void) | undefined;

function mountWorkbench({
  requests = [FIRST_REQUEST, SECOND_REQUEST],
  characters = ROSTER,
  beforeDecision,
  readRequests,
  authBootstrap,
}: {
  requests?: (typeof FIRST_REQUEST)[];
  characters?: typeof ROSTER;
  beforeDecision?: () => Promise<Response | undefined>;
  readRequests?: () => Promise<(typeof FIRST_REQUEST)[]>;
  authBootstrap?: Promise<AuthSessionResponse>;
} = {}) {
  const dom = new JSDOM('<div id="app"></div>', { url: "http://localhost/ke/my" });
  const { document } = dom.window;
  vi.spyOn(dom.window.HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", dom.window);
  let pending = requests;
  let roster = characters;
  const api = vi.fn(async (path: string, init?: RequestInit): Promise<Response> => {
    if (path === "/api/v1/auth/me" && authBootstrap) return Response.json(await authBootstrap);
    if (path === "/api/v1/auth/session/refresh") {
      const auth = await authBootstrap;
      return Response.json({ expires_at: auth?.expires_at, csrf_token: auth?.csrf_token });
    }
    if (path === "/api/v1/auth/logout") return new Response(null, { status: 204 });
    if (path === "/api/v1/ke/characters") return Response.json({ characters: roster });
    if (path === REQUESTS_PATH) return Response.json({ requests: readRequests ? await readRequests() : pending });
    const request = pending.find(({ id }) => path === `${REQUESTS_PATH}/${id}/decision`);
    if (request && init?.method === "POST" && typeof init.body === "string") {
      const failure = await beforeDecision?.();
      if (failure) {
        if (failure.status === 409 || failure.status === 404) {
          pending = pending.filter(({ id }) => id !== request.id);
        }
        return failure;
      }
      const { approve } = JSON.parse(init.body);
      pending = pending.filter(({ id }) => id !== request.id);
      if (approve) {
        roster = roster.filter(({ aid, cid, nid }) =>
          aid !== request.aid || cid !== request.cid || nid !== request.nid);
      }
      return new Response(null, { status: 204 });
    }
    if (path.startsWith("/api/v1/ke/profiles?")) {
      const nid = Number(new URLSearchParams(path.split("?")[1]).get("nid"));
      return Response.json({ profiles: [{ id: nid, name: nid === 5 ? "巡守路线" : "铃音路线", is_active: false }] });
    }
    if (path === "/api/v1/ke/profiles/3" || path === "/api/v1/ke/profiles/5") {
      const id = Number(path.at(-1));
      return Response.json({
        id, aid: 10, cid: 50, nid: id, name: id === 5 ? "巡守路线" : "铃音路线",
        is_active: false, config_text: "attackAuto 2\n", mon_control: null, pickupitems: null, items_control: null, timeouts: null,
      });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", api);
  const store = new AuthStore(new AuthApi((path, init) => api(String(path), init)), { broadcastChannel: null });
  if (!authBootstrap) store.initializeFromBootstrap(session("original-owner", "南门守望"));
  const root = document.querySelector<HTMLElement>("#app")!;
  const unsubscribe = mountKePage(root, store);
  cleanupWorkbench = () => {
    unsubscribe();
    dom.window.close();
  };
  const panel = () => root.querySelector<HTMLElement>("#ke-transfer-requests");
  const rows = () => Array.from(panel()?.querySelectorAll("li") ?? []);
  const status = () => root.querySelector("#ke-transfer-status")?.textContent ?? "";
  const button = (row: HTMLLIElement, label: string) =>
    Array.from(row.querySelectorAll("button")).find((item) => item.textContent === label)!;
  return { api, dom, root, store, panel, rows, status, button };
}

describe("KE workbench transfer approvals", () => {
  afterEach(() => {
    cleanupWorkbench?.();
    cleanupWorkbench = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("loads approvals through the web session and keeps the whole panel hidden when empty", async () => {
    const { api, root, panel, rows, status } = mountWorkbench({ requests: [] });
    expect(panel()?.hidden ?? true).toBe(true);
    await vi.waitFor(() => {
      expect(root.querySelector("#ke-char-name")?.textContent).toBe("雾林巡守");
      expect(api).toHaveBeenCalledWith(REQUESTS_PATH, expect.objectContaining({ credentials: "same-origin" }));
    });
    expect(panel()?.hidden ?? true).toBe(true);
    expect(rows()).toHaveLength(0);
    expect(status()).toBe("");
  });

  it("shows the current scope and every pending destination above the existing roster", async () => {
    const { dom, root, panel, rows } = mountWorkbench();
    await vi.waitFor(() => expect(panel()?.hidden).toBe(false));
    const section = panel()!;
    expect(root.querySelector(".ke-hero")?.nextElementSibling).toBe(section);
    const following = dom.window.Node.DOCUMENT_POSITION_FOLLOWING;
    expect(section.compareDocumentPosition(root.querySelector("#ke-char-card")!) & following).toBe(following);
    expect(section.textContent).toContain("2 条待处理");
    expect(section.textContent).toContain("南门守望");
    const [first, second] = rows();
    expect(first?.textContent).toContain("雾林巡守");
    expect(first?.textContent).toContain("进阶二转");
    expect(first?.textContent).toContain("海风商行");
    expect(first?.textContent).toContain("owner-4182");
    expect(second?.textContent).toContain("晨钟铃音");
    expect(second?.textContent).toContain("三转");
    expect(second?.textContent).toContain("owner-9071");
    expect(second?.textContent).toContain("北门<strong>交易所</strong>");
  });

  it("removes each rejected request while keeping both characters in the roster", async () => {
    const { api, root, panel, rows, status, button } = mountWorkbench();
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    button(rows()[0]!, "拒绝").click();
    await vi.waitFor(() => {
      expect(rows()).toHaveLength(1);
      expect(button(rows()[0]!, "拒绝").disabled).toBe(false);
    });
    expect(api).toHaveBeenCalledWith(`${REQUESTS_PATH}/18/decision`, expect.objectContaining({
      method: "POST", body: '{"approve":false}', credentials: "same-origin",
    }));
    expect(rows()[0]?.textContent).toContain("晨钟铃音");
    expect(root.querySelector("#ke-char-name")?.textContent).toBe("雾林巡守");
    button(rows()[0]!, "拒绝").click();
    await vi.waitFor(() => {
      expect(panel()?.hidden).toBe(true);
      expect(status()).toContain("已拒绝");
      expect(api.mock.calls.filter(([path]) => path === REQUESTS_PATH)).toHaveLength(3);
    });
    expect(root.querySelectorAll(".ke-char-card-chip")).toHaveLength(2);
  });

  it("selects another character and refreshes its profiles when the current one is approved", async () => {
    const { api, root, panel, rows, status, button } = mountWorkbench({ requests: [FIRST_REQUEST] });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    button(rows()[0]!, "批准换绑").click();
    await vi.waitFor(() => {
      expect(panel()?.hidden).toBe(true);
      expect(root.querySelector("#ke-char-name")?.textContent).toBe("晨钟铃音");
      expect(root.querySelector("#ke-profile-list")?.textContent).toContain("铃音路线");
      expect(status()).toContain("已批准");
    });
    expect(api).toHaveBeenCalledWith(`${REQUESTS_PATH}/18/decision`, expect.objectContaining({
      method: "POST", body: '{"approve":true}', credentials: "same-origin",
    }));
    expect(api.mock.calls.filter(([path]) => path === "/api/v1/ke/characters")).toHaveLength(2);
    expect(root.querySelector('[data-key="10:50:5"]')).toBeNull();
    expect(root.querySelector('[data-key="10:50:3"]')?.getAttribute("aria-pressed")).toBe("true");
  });

  it("preserves an unsaved edit when a different character is transferred", async () => {
    const { dom, root, rows, status, button } = mountWorkbench({ requests: [SECOND_REQUEST] });
    await vi.waitFor(() => {
      expect(rows()).toHaveLength(1);
      expect(root.querySelector(".ke-profile-name")?.textContent).toBe("巡守路线");
    });
    const edit = Array.from(root.querySelectorAll("button")).find((item) => item.textContent === "编辑")!;
    edit.click();
    const nameInput = root.querySelector<HTMLInputElement>("#ke-profile-name")!;
    await vi.waitFor(() => expect(nameInput.value).toBe("巡守路线"));
    nameInput.value = "待保存巡守路线";
    nameInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    button(rows()[0]!, "批准换绑").click();
    await vi.waitFor(() => {
      expect(root.querySelector('[data-key="10:50:3"]')).toBeNull();
      expect(status()).toContain("已批准");
    });
    expect(root.querySelector<HTMLElement>("#ke-editor")?.hidden).toBe(false);
    expect(root.querySelector<HTMLElement>("#ke-dirty")?.hidden).toBe(false);
    expect(nameInput.value).toBe("待保存巡守路线");
  });

  it("keeps a draft when the owner cancels approval for the character they are editing", async () => {
    const { api, dom, root, rows, button } = mountWorkbench({ requests: [FIRST_REQUEST] });
    const confirm = vi.spyOn(dom.window, "confirm").mockReturnValue(false);
    await vi.waitFor(() => {
      expect(rows()).toHaveLength(1);
      expect(root.querySelector(".ke-profile-name")?.textContent).toBe("巡守路线");
    });
    Array.from(root.querySelectorAll("button")).find((item) => item.textContent === "编辑")!.click();
    const name = root.querySelector<HTMLInputElement>("#ke-profile-name")!;
    await vi.waitFor(() => expect(name.value).toBe("巡守路线"));
    name.value = "仍在修改";
    name.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    button(rows()[0]!, "批准换绑").click();
    expect(confirm).toHaveBeenCalledOnce();
    expect(api.mock.calls.some(([path]) => path.endsWith("/decision"))).toBe(false);
    expect(rows()).toHaveLength(1);
    expect(name.value).toBe("仍在修改");
  });

  it.each([404, 409])("refreshes the visible requests after a %s decision conflict", async (httpStatus) => {
    const { root, panel, rows, status, button } = mountWorkbench({
      requests: [FIRST_REQUEST],
      beforeDecision: async () => Response.json({
        error: { code: httpStatus === 404 ? "KE_TRANSFER_NOT_FOUND" : "KE_TRANSFER_STALE" },
      }, { status: httpStatus }),
    });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    button(rows()[0]!, "批准换绑").click();
    await vi.waitFor(() => expect(panel()?.hidden).toBe(true));
    expect(status()).toContain("申请已处理或已失效");
    expect(root.querySelector("#ke-char-name")?.textContent).toBe("雾林巡守");
  });

  it("allows retry when saving a decision fails", async () => {
    const { panel, rows, status, button } = mountWorkbench({
      requests: [FIRST_REQUEST],
      beforeDecision: vi.fn()
        .mockResolvedValueOnce(new Response(null, { status: 500 }))
        .mockResolvedValue(undefined),
    });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    const approve = button(rows()[0]!, "批准换绑");
    approve.click();
    expect(approve.disabled).toBe(true);
    await vi.waitFor(() => expect(approve.disabled).toBe(false));
    expect(status()).toContain("请重试");
    expect(panel()?.hidden).toBe(false);
    approve.click();
    await vi.waitFor(() => expect(panel()?.hidden).toBe(true));
    expect(status()).toContain("已批准");
  });

  it("waits for delayed session bootstrap before showing the owner's display name and requests", async () => {
    const bootstrap = deferred<AuthSessionResponse>();
    const { api, root, panel, rows } = mountWorkbench({
      requests: [FIRST_REQUEST],
      authBootstrap: bootstrap.promise,
    });
    await vi.waitFor(() => expect(root.querySelector("#ke-char-name")?.textContent).toBe("雾林巡守"));
    expect(panel()?.hidden).toBe(true);
    expect(api.mock.calls.some(([path]) => path === REQUESTS_PATH)).toBe(false);
    bootstrap.resolve(session("original-owner", "南门守望"));
    await vi.waitFor(() => expect(rows()[0]?.textContent ?? "").toContain("南门守望"));
    expect(panel()?.hidden).toBe(false);
  });

  it("discards the previous account's late pending-list response after switching accounts", async () => {
    const oldList = deferred<(typeof FIRST_REQUEST)[]>();
    const { api, panel, rows, store } = mountWorkbench({
      readRequests: vi.fn().mockReturnValueOnce(oldList.promise).mockResolvedValue([SECOND_REQUEST]),
    });
    await vi.waitFor(() => expect(api.mock.calls.some(([path]) => path === REQUESTS_PATH)).toBe(true));
    const requestIndex = api.mock.calls.findIndex(([path]) => path === REQUESTS_PATH);
    store.setSession(session("other-owner", "北门晚风"));
    await vi.waitFor(() => expect(rows()[0]?.textContent ?? "").toContain("北门晚风"));
    oldList.resolve([FIRST_REQUEST]);
    await api.mock.results[requestIndex]?.value;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(panel()?.hidden).toBe(false);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain("晨钟铃音");
    expect(panel()?.textContent).not.toContain("雾林巡守");
  });

  it("clears pending rows on logout and ignores the prior account's in-flight decision", async () => {
    const decision = deferred<Response | undefined>();
    const { api, root, panel, rows, status, button, store } = mountWorkbench({
      requests: [FIRST_REQUEST],
      beforeDecision: () => decision.promise,
    });
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    button(rows()[0]!, "批准换绑").click();
    const decisionIndex = api.mock.calls.findIndex(([path]) => path.endsWith("/decision"));
    expect(decisionIndex).toBeGreaterThan(-1);
    await store.logout();
    expect(panel()?.hidden).toBe(true);
    expect(rows()).toHaveLength(0);
    expect(status()).toBe("");
    decision.resolve(undefined);
    await api.mock.results[decisionIndex]?.value;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(api.mock.calls.filter(([path]) => path === REQUESTS_PATH)).toHaveLength(1);
    expect(root.querySelector("#ke-char-name")?.textContent).toBe("雾林巡守");
    expect(status()).toBe("");
  });
});
