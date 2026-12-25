import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountAdminHostingPage } from "../src/admin-hosting-page";
import type { HostingAdminApi, HostingDetail, HostingOverview, InstanceView } from "../src/admin-hosting-api";
import { AuthApiError } from "../src/auth/api";
import { DAY, EVIL, MIN, NOW, agentView, detailOf, instanceView, overviewOf } from "./admin-hosting-fixtures";

const POLL = 30_000;
const active = (level: number) => ({ status: "active", user: { id: "1", permission_level: level }, expiresAt: Number.MAX_SAFE_INTEGER, mailAvailability: null });
const flush = () => vi.advanceTimersByTimeAsync(0);

const LIST = [
  instanceView("r1", { char_name: "白露为霜" }), instanceView("r2", { char_name: "北极熊猫", agent_id: "a2" }),
  instanceView("r3", { char_name: "铁匠老王", state: "stopped", agent_id: null, stop_reason: "user" }),
];
const AGENTS = [agentView("a1", { name: "vps-1", used: 1 }), agentView("a2", { name: "vps-2", used: 1 })];

function mount(options: { state?: object; overview?: HostingOverview; offline?: boolean; detail?: (id: string) => HostingDetail } = {}) {
  const dom = new JSDOM('<main id="app"></main>', { url: "http://localhost/account/admin/hosting", pretendToBeVisual: true });
  const { document } = dom.window;
  // jsdom 没有实现模态对话框：只补上打开、关闭与 close 事件，按键行为由真实浏览器另行检查。
  dom.window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute("open", ""); };
  dom.window.HTMLDialogElement.prototype.close = function close() {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    this.dispatchEvent(new dom.window.Event("close"));
  };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", dom.window);
  let state: object = options.state ?? active(100);
  const listeners = new Set<() => void>();
  const server = { overview: options.overview ?? overviewOf(LIST, AGENTS) };
  const find = (id: string): InstanceView => server.overview.instances.find((item) => item.id === id) ?? instanceView(id);
  const api = {
    overview: vi.fn(async (): Promise<HostingOverview> => { if (options.offline) throw new Error("offline"); return { ...server.overview, server_time_ms: Date.now() }; }),
    detail: vi.fn(async (id: string) => (options.detail ?? ((key: string) => detailOf(find(key))))(id)),
    act: vi.fn(async () => {}), disable: vi.fn(async () => {}), move: vi.fn(async () => {}), reveal: vi.fn(async () => "player54"),
    updateAgent: vi.fn(async () => {}), drain: vi.fn(async () => 1),
  } satisfies HostingAdminApi;
  const root = document.querySelector<HTMLElement>("#app")!;
  const unmount = mountAdminHostingPage(root, { store: { getState: () => state, subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); } } as never, api });
  const q = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const page = {
    root, document, api, server, unmount, q,
    text: (selector: string) => (q(selector)?.textContent ?? "").replace(/\s+/gu, " ").trim(),
    drawer: () => q("#hst-drawer"), dialog: () => q<HTMLDialogElement>("#hst-dialog"), toast: () => page.text("#hst-toast"),
    rows: () => [...root.querySelectorAll<HTMLElement>("#hst-table tbody tr")].map((row) => row.dataset.id),
    setState: (next: object) => { state = next; for (const listener of listeners) listener(); },
    click: async (selector: string) => { const target = q<HTMLButtonElement>(selector); target.focus(); target.click(); await flush(); },
    open: (id: string) => page.click(`#hst-table button[data-id="${id}"]`),
    act: (action: string) => page.click(`#hst-drawer [data-act="${action}"]`),
    submit: async () => { q("#hst-dialog form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); await flush(); },
    fill: (selector: string, value: string) => { const input = q<HTMLInputElement>(selector); input.value = value; input.dispatchEvent(new dom.window.Event("input", { bubbles: true })); input.dispatchEvent(new dom.window.Event("change", { bubbles: true })); },
    key: async (key: string, target: EventTarget = document.activeElement ?? document) => { target.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); await flush(); },
    visibility: async (value: string) => { Object.defineProperty(document, "visibilityState", { configurable: true, value }); document.dispatchEvent(new dom.window.Event("visibilitychange")); await flush(); },
    poll: () => vi.advanceTimersByTimeAsync(POLL),
  };
  return page;
}

async function ready(options: Parameters<typeof mount>[0] = {}) {
  const page = mount(options);
  await flush();
  return page;
}

beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("访问控制", () => {
  it("未登录、普通用户都不发请求", async () => {
    const anonymous = await ready({ state: { status: "anonymous" } });
    expect(anonymous.text("#hst-gate")).toBe("请先登录管理员账号。登录账号");
    expect(anonymous.q("#hst-gate [data-open-login]")).not.toBeNull();
    const normal = await ready({ state: active(1) });
    expect(normal.text("#hst-gate")).toBe("页面不存在。");
    await normal.poll();
    for (const page of [anonymous, normal]) {
      expect(page.q("#hst-main").hidden).toBe(true);
      expect(page.api.overview).not.toHaveBeenCalled();
    }
  });

  it("登录后开始读取；退出登录后清掉已显示的数据并停止轮询", async () => {
    const page = await ready({ state: { status: "anonymous" } });
    page.setState(active(100));
    await flush();
    expect(page.rows()).toEqual(["r1", "r2", "r3"]);
    await page.open("r1");
    page.setState({ status: "anonymous" });
    await page.poll();
    expect(page.api.overview).toHaveBeenCalledTimes(1);
    expect(page.root.textContent).not.toContain("白露为霜");
    expect(page.drawer().hidden).toBe(true);
  });

  it("接口返回 401 后停止轮询，显示登录入口", async () => {
    const page = await ready();
    page.api.overview.mockRejectedValueOnce(new AuthApiError(401, "AUTH_UNAUTHENTICATED", "请先登录"));
    await page.poll();
    expect(page.q("#hst-gate [data-open-login]")).not.toBeNull();
    await page.poll();
    expect(page.api.overview).toHaveBeenCalledTimes(2);
  });
});

describe("读取与自动刷新", () => {
  it("显示服务器、角色与数量，每 30 秒刷新", async () => {
    const page = await ready();
    expect(page.root.querySelectorAll(".hst-vps")).toHaveLength(2);
    expect(page.text("#hst-tabs")).toContain("全部3");
    expect(page.text("#hst-fresh")).toBe("每 30 秒自动刷新，刚刚更新");
    page.server.overview = overviewOf(LIST.slice(0, 1), AGENTS);
    await page.poll();
    expect(page.rows()).toEqual(["r1"]);
  });

  it("刷新不打断操作：侧栏、筛选、搜索内容与焦点都保留", async () => {
    const page = await ready();
    await page.click('#hst-tabs [data-id="running"]');
    page.fill("#hst-agent", "a1");
    await page.open("r1");
    page.q("#hst-search").focus();
    page.fill("#hst-search", "白露");
    page.server.overview = overviewOf([...LIST, instanceView("r4", { char_name: "白露二号" })], [...AGENTS, agentView("a3")]);
    await page.poll();
    expect(page.q<HTMLInputElement>("#hst-search").value).toBe("白露");
    expect(page.document.activeElement).toBe(page.q("#hst-search"));
    expect(page.q<HTMLSelectElement>("#hst-agent").value).toBe("a1");
    expect(page.q('#hst-tabs [data-id="running"]').getAttribute("aria-pressed")).toBe("true");
    expect(page.rows()).toEqual(["r1", "r4"]);
    expect(page.drawer().hidden).toBe(false);
    expect(page.api.detail).toHaveBeenCalledTimes(2);
  });

  it("刷新后，键盘焦点仍在原来的按钮上；对话框与已填内容保留", async () => {
    const page = await ready();
    await page.open("r1");
    const stop = () => page.q('#hst-drawer [data-act="stop"]');
    stop().focus();
    const focus = vi.spyOn(page.document.defaultView!.HTMLElement.prototype, "focus");
    const before = stop();
    page.server.overview = overviewOf(LIST.map((item) => ({ ...item, char_name: `${item.char_name}改` })), AGENTS);
    await page.poll();
    expect(stop()).not.toBe(before);
    expect(page.document.activeElement).toBe(stop());
    // 默认的 focus() 会把页面滚回这个按钮，打断正在往下看的人。
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
    focus.mockRestore();
    await page.act("disable");
    page.fill("#hst-dialog textarea", "写到一半");
    await page.poll();
    expect(page.dialog().open).toBe(true);
    expect(page.q<HTMLTextAreaElement>("#hst-dialog textarea").value).toBe("写到一半");
  });

  it("标签页隐藏时停止，切回来立即读一次", async () => {
    const page = await ready();
    await page.visibility("hidden");
    await vi.advanceTimersByTimeAsync(5 * POLL);
    expect(page.api.overview).toHaveBeenCalledTimes(1);
    await page.visibility("visible");
    expect(page.api.overview).toHaveBeenCalledTimes(2);
    await page.poll();
    expect(page.api.overview).toHaveBeenCalledTimes(3);
  });

  it("读取失败时保留旧数据并说明有多旧，之后继续重试", async () => {
    const page = await ready();
    page.api.overview.mockRejectedValue(new Error("offline"));
    await vi.advanceTimersByTimeAsync(4 * POLL);
    expect(page.rows()).toHaveLength(3);
    expect(page.text("#hst-fresh")).toBe("更新失败，显示的是 2 分钟前的数据");
    page.api.overview.mockResolvedValue(overviewOf([], AGENTS));
    await page.click('[data-act="refresh"]');
    expect(page.text("#hst-fresh")).toBe("每 30 秒自动刷新，刚刚更新");
  });

  it("第一次就读取失败：说明原因，不显示空列表", async () => {
    const page = await ready({ offline: true });
    expect(page.text("#hst-fleet")).toContain("暂时读不到托管数据");
    expect(page.text("#hst-table")).toBe("");
  });

  it("较早发出的读取晚到时不覆盖新数据", async () => {
    const page = await ready();
    let finish!: (value: HostingOverview) => void;
    page.api.overview.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await page.click('[data-act="refresh"]');
    page.server.overview = overviewOf(LIST.slice(0, 1), AGENTS);
    await page.click('[data-act="refresh"]');
    finish(overviewOf(LIST, AGENTS));
    await flush();
    expect(page.rows()).toEqual(["r1"]);
  });

  it("卸载后不再请求", async () => {
    const page = await ready();
    page.unmount();
    await vi.advanceTimersByTimeAsync(5 * POLL);
    await page.visibility("visible");
    expect(page.api.overview).toHaveBeenCalledTimes(1);
  });
});

describe("筛选与详情", () => {
  it("点服务器名称只看这台；清除筛选恢复", async () => {
    const page = await ready();
    page.fill("#hst-search", "不存在");
    expect(page.text("#hst-table")).toContain("没有符合条件的角色");
    await page.click('#hst-table [data-act="clear"]');
    expect(page.rows()).toHaveLength(3);
    await page.click('#hst-fleet [data-act="only"][data-id="a2"]');
    expect(page.rows()).toEqual(["r2"]);
    expect(page.q<HTMLSelectElement>("#hst-agent").value).toBe("a2");
  });

  it("列表先显示 12 个，点“再显示”加 20 个", async () => {
    const page = await ready({ overview: overviewOf(Array.from({ length: 40 }, (_, index) => instanceView(`n${index}`)), AGENTS) });
    expect(page.rows()).toHaveLength(12);
    await page.click('[data-act="more"]');
    expect(page.rows()).toHaveLength(32);
  });

  it("点格子打开详情，Esc 关闭并把焦点还给原来的格子", async () => {
    const page = await ready();
    await page.click('#hst-fleet .hst-slot[data-id="r2"]');
    expect(page.text("#hst-drawer h2")).toBe("北极熊猫");
    expect(page.document.activeElement).toBe(page.q('#hst-drawer [data-act="close"]'));
    await page.poll();
    await page.key("Escape");
    expect(page.drawer().hidden).toBe(true);
    expect(page.document.activeElement).toBe(page.q('#hst-fleet .hst-slot[data-id="r2"]'));
  });

  it("快速切换角色时，只显示最后打开的那个", async () => {
    const page = await ready();
    let finish!: (value: HostingDetail) => void;
    page.api.detail.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await page.open("r1");
    expect(page.text("#hst-drawer")).toContain("正在读取详情");
    await page.open("r2");
    finish(detailOf(instanceView("r1", { user: { id: 999, display_name: "别人", email: "other@example.com" } })));
    await flush();
    expect(page.text("#hst-drawer h2")).toBe("北极熊猫");
    expect(page.text("#hst-drawer")).not.toContain("别人");
  });

  it("详情读取失败时说明；角色被删除时只剩关闭按钮", async () => {
    const page = await ready();
    page.api.detail.mockRejectedValueOnce(new Error("x"));
    await page.open("r1");
    expect(page.text("#hst-drawer [role=alert]")).toContain("详情读取失败");
    page.server.overview = overviewOf(LIST.slice(1), AGENTS);
    page.api.detail.mockRejectedValueOnce(new AuthApiError(404, "KE_INSTANCE_NOT_FOUND", "托管实例不存在"));
    await page.poll();
    expect(page.text("#hst-drawer")).toContain("这个角色已被删除");
    expect([...page.drawer().querySelectorAll("[data-act]")].map((item) => (item as HTMLElement).dataset.act)).toEqual(["close"]);
  });

  it("“显示”游戏账号只对当前打开的这一次有效", async () => {
    const page = await ready();
    await page.open("r1");
    expect(page.text("#hst-drawer")).toContain("pl****54");
    await page.act("reveal");
    expect(page.api.reveal).toHaveBeenCalledExactlyOnceWith("r1");
    expect(page.text("#hst-drawer")).toContain("游戏账号player54");
    await page.poll();
    expect(page.text("#hst-drawer")).not.toContain("pl****54");
    await page.open("r2");
    await page.open("r1");
    expect(page.text("#hst-drawer")).toContain("pl****54");
    await page.act("reveal");
    await page.act("close");
    await page.open("r1");
    expect(page.text("#hst-drawer")).toContain("pl****54");
  });
});

describe("操作", () => {
  it("启动、重载、解除停用、暂停接新：直接执行，成功后立即刷新", async () => {
    const page = await ready({ overview: overviewOf([...LIST, instanceView("r5", { state: "disabled", agent_id: null, disabled_reason: "x" })], AGENTS) });
    await page.open("r3");
    await page.act("start");
    expect(page.api.act).toHaveBeenLastCalledWith("r3", "start");
    expect(page.api.overview).toHaveBeenCalledTimes(2);
    expect(page.toast()).toContain("正在启动");
    await page.open("r1");
    await page.act("sync");
    expect(page.api.act).toHaveBeenLastCalledWith("r1", "sync-config");
    await page.open("r5");
    await page.act("enable");
    expect(page.api.act).toHaveBeenLastCalledWith("r5", "enable");
    await page.click('#hst-fleet [data-act="toggle"][data-id="a1"]');
    expect(page.api.updateAgent).toHaveBeenLastCalledWith("a1", { accepting: false });
    expect(page.toast()).toContain("vps-1 已暂停接新");
    expect(page.dialog().open).toBe(false);
  });

  it("停止：先确认；取消不发请求，并把焦点还给按钮", async () => {
    const page = await ready();
    await page.open("r1");
    await page.act("stop");
    expect(page.text("#hst-dialog h2")).toBe("停止「白露为霜」？");
    expect(page.api.act).not.toHaveBeenCalled();
    await page.click('#hst-dialog [data-act="cancel"]');
    expect(page.dialog().open).toBe(false);
    expect(page.document.activeElement).toBe(page.q('#hst-drawer [data-act="stop"]'));
    await page.act("stop");
    await page.submit();
    expect(page.api.act).toHaveBeenCalledExactlyOnceWith("r1", "stop");
    expect(page.dialog().open).toBe(false);
  });

  it("停用：原因必填，换行会合并成空格", async () => {
    const page = await ready();
    await page.open("r1");
    await page.act("disable");
    expect(page.q<HTMLTextAreaElement>("#hst-dialog textarea").maxLength).toBe(200);
    page.fill("#hst-dialog textarea", " \n ");
    await page.submit();
    expect(page.text("#hst-dialog [role=alert]")).toBe("请填写停用原因。");
    expect(page.api.disable).not.toHaveBeenCalled();
    page.fill("#hst-dialog textarea", " 多次投诉\n抢怪 ");
    await page.submit();
    expect(page.api.disable).toHaveBeenCalledExactlyOnceWith("r1", "多次投诉 抢怪");
  });

  it("换服务器：不可选的写明原因；一台都没有时不能提交", async () => {
    const agents = [...AGENTS, agentView("a3", { name: "vps-3", health: "paused", accepting: false }), agentView("a4", { name: "vps-4", used: 5 })];
    const page = await ready({ overview: overviewOf(LIST, agents) });
    await page.open("r1");
    await page.act("move");
    const options = [...page.dialog().querySelectorAll("option")];
    expect(options.map((option) => [option.value, option.disabled, option.textContent])).toEqual([
      ["a2", false, "vps-2，剩 4 个空位"], ["a3", true, "vps-3，暂停接新"], ["a4", true, "vps-4，已满"],
    ]);
    expect(page.text("#hst-dialog")).toContain("会先在 vps-1 下线");
    await page.submit();
    expect(page.api.move).toHaveBeenCalledExactlyOnceWith("r1", "a2");
    page.server.overview = overviewOf(LIST, [AGENTS[0]!, ...agents.slice(2)]);
    await page.poll();
    await page.act("move");
    expect(page.text("#hst-dialog")).toContain("没有可以换过去的服务器");
    expect(page.q("#hst-dialog [type=submit]")).toBeNull();
  });

  it("改上限：只接受 1～100 的整数", async () => {
    const page = await ready();
    await page.click('#hst-fleet [data-act="cap"][data-id="a1"]');
    expect(page.q<HTMLInputElement>("#hst-dialog input").value).toBe("5");
    for (const bad of ["", "0", "101", "1.5"]) {
      page.fill("#hst-dialog input", bad);
      await page.submit();
      expect(page.text("#hst-dialog [role=alert]")).toBe("上限需要是 1～100 的整数。");
    }
    page.fill("#hst-dialog input", "40");
    await page.submit();
    expect(page.api.updateAgent).toHaveBeenCalledExactlyOnceWith("a1", { max_instances: 40 });
  });

  it("清空：说明移动几个、空位几个、约几个排队", async () => {
    const list = Array.from({ length: 24 }, (_, index) => instanceView(`m${index}`));
    const page = await ready({ overview: overviewOf(list, [agentView("a1", { name: "vps-1", used: 24, max_instances: 40 }), agentView("a2", { used: 1, max_instances: 10 })]) });
    await page.click('#hst-fleet [data-act="drain"][data-id="a1"]');
    for (const part of ["清空 vps-1？", "移动 24 个", "空位 9 个", "约 15 个"]) expect(page.text("#hst-dialog")).toContain(part);
    page.api.drain.mockResolvedValueOnce(24);
    await page.submit();
    expect(page.api.drain).toHaveBeenCalledExactlyOnceWith("a1");
    expect(page.toast()).toContain("24 个角色");
  });

  it("请求期间按钮禁用，重复点击只发一次，也不能用 Esc 关掉对话框", async () => {
    const page = await ready();
    let finish!: () => void;
    page.api.act.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    await page.open("r1");
    await page.act("stop");
    await page.submit();
    await page.submit();
    expect(page.api.act).toHaveBeenCalledTimes(1);
    expect(page.q<HTMLButtonElement>("#hst-dialog [type=submit]").disabled).toBe(true);
    const cancel = new (page.document.defaultView as unknown as typeof window).Event("cancel", { cancelable: true });
    page.dialog().dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);
    finish();
    await flush();
    expect(page.dialog().open).toBe(false);
    expect(page.q<HTMLButtonElement>('#hst-drawer [data-act="stop"]').disabled).toBe(false);
  });

  it("状态已变化（409）：显示服务端说明并立即刷新；对话框里可以直接重试", async () => {
    const page = await ready();
    await page.open("r1");
    await page.act("move");
    page.api.move.mockRejectedValueOnce(new AuthApiError(409, "KE_HOSTED_CONFLICT", "目标服务器已没有空位，请换一台"));
    await page.submit();
    expect(page.text("#hst-dialog [role=alert]")).toBe("目标服务器已没有空位，请换一台");
    expect(page.api.overview).toHaveBeenCalledTimes(2);
    await page.submit();
    expect(page.api.move).toHaveBeenCalledTimes(2);
    expect(page.dialog().open).toBe(false);
    page.api.act.mockRejectedValueOnce(new AuthApiError(409, "KE_HOSTED_CONFLICT", "角色状态刚刚变化，请刷新后再试"));
    await page.act("sync");
    expect(page.toast()).toBe("角色状态刚刚变化，请刷新后再试");
    expect(page.q("#hst-toast").classList.contains("is-error")).toBe(true);
  });

  it("操作时登录失效：关闭对话框并显示登录入口", async () => {
    const page = await ready();
    await page.open("r1");
    await page.act("stop");
    page.api.act.mockRejectedValueOnce(new AuthApiError(401, "AUTH_UNAUTHENTICATED", "请先登录"));
    await page.submit();
    expect(page.dialog().open).toBe(false);
    expect(page.q("#hst-gate [data-open-login]")).not.toBeNull();
  });

  it("对话框里的角色名与服务器名转义；到期的角色不能启动", async () => {
    const page = await ready({
      overview: overviewOf([instanceView("e1", { char_name: EVIL }), instanceView("e2", { state: "stopped", agent_id: null })], [agentView("a1", { name: EVIL, used: 1 }), agentView("a2", { name: EVIL })]),
      detail: (id) => detailOf(instanceView(id), { entitlement: { eligible: false, hosting_expires_at: NOW - DAY, cap: 1, used: 0 } }),
    });
    await page.open("e1");
    for (const action of ["stop", "disable", "move"]) {
      await page.act(action);
      expect(page.root.querySelector("#hst-dialog img, #hst-drawer img, #hst-fleet img, #hst-filters img")).toBeNull();
      await page.click('#hst-dialog [data-act="cancel"]');
    }
    await page.open("e2");
    expect(page.q<HTMLButtonElement>('#hst-drawer [data-act="start"]').disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(MIN);
  });
});
