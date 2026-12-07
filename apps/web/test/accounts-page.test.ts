import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { mountAccountsPage } from "../src/accounts-page";
import { ApiError } from "../src/api";
import { track } from "../src/analytics";

vi.mock("../src/analytics", () => ({
  AnalyticsEvent: { AccountsUsage: "accounts_usage" },
  track: vi.fn(),
}));

const ONLINE_PAYLOAD = {
  state: "online" as const,
  data: {
    updatetime: "202609251937",
    inminute: "295 min",
    name: "暴力男团",
    class: 4016,
    base_level: 99,
    job_level: 70,
    hp: "6850",
    max_hp: "6999",
    sp: "581",
    max_sp: "700",
    base_exp: "63721856",
    nextbaseexp: "99999999",
    job_exp: "58923440",
    nextjobexp: "999999999",
    last_map: "cmd_fild04",
    autoattack: 0,
    autoloot: 49,
    weight: 11490,
    maxweight: 53300,
    changebexp: 50783,
    changejexp: 44414,
  },
};

// 2026-09-25 19:40 +08:00, three minutes after the payload's updatetime
const FIXED_NOW = Date.UTC(2026, 8, 25, 11, 40);

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function mount(
  api: unknown,
  seed?: Array<{ id: string; password: string; addedAt: number; nid?: number }>,
) {
  const dom = new JSDOM('<main id="app"></main>', {
    url: "http://localhost/accounts",
  });
  const previousDocument = globalThis.document;
  const previousWindow = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: dom.window.document,
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: dom.window,
  });
  if (seed)
    dom.window.localStorage.setItem("lastro.accounts.v1", JSON.stringify(seed));
  const root = dom.window.document.querySelector<HTMLElement>("#app")!;
  mountAccountsPage(root, api as never, {
    storage: dom.window.localStorage,
    now: () => FIXED_NOW,
  });
  const restore = () => {
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: previousDocument,
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: previousWindow,
    });
  };
  return { dom, root, storage: dom.window.localStorage, restore };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("accounts page", () => {
  it("renders V1 launcher, enabled V2 IWA launcher, and the privacy notice with GitHub link", () => {
    const { root, restore } = mount({ getAccountStatus: vi.fn() });
    try {
      const v1 = root.querySelector<HTMLButtonElement>(
        ".accounts-launch--primary",
      )!;
      expect(v1.id).toBe("accounts-launch-v1");
      expect(v1.textContent).toContain("老旧客户端");
      const v2 = root.querySelector<HTMLButtonElement>(
        ".accounts-launch--v2",
      )!;
      expect(v2.id).toBe("accounts-launch-v2");
      expect(v2.disabled).toBe(false);
      expect(v2.textContent).toContain("进阶客户端");
      expect(root.querySelector(".accounts-privacy")?.textContent).toContain(
        "转发",
      );
      expect(root.querySelector(".accounts-privacy")?.textContent).toContain(
        "油猴",
      );
      expect(
        root
          .querySelector<HTMLAnchorElement>(".accounts-script-link")
          ?.getAttribute("href"),
      ).toBe("/lastro-direct.user.js");
      expect(
        root.querySelector<HTMLAnchorElement>(".accounts-github")?.href,
      ).toBe("https://github.com/parkerjj/LastROLTSD");
      expect(
        root
          .querySelector('.site-nav a[aria-current="page"]')
          ?.getAttribute("href"),
      ).toBe("/accounts");
    } finally {
      restore();
    }
  });

  it("defaults to opening the same-origin /play launcher in a foreground tab, one per click", () => {
    const { dom, root, restore } = mount({ getAccountStatus: vi.fn() });
    const playTab = { postMessage: vi.fn(), closed: false };
    dom.window.open = vi.fn(() => playTab as unknown as Window);
    const button = root.querySelector<HTMLButtonElement>(
      "#accounts-launch-v1",
    )!;
    try {
      expect(
        root.querySelector<HTMLInputElement>("#accounts-launch-popup")!.checked,
      ).toBe(false);
      button.click();
      button.click();
      expect(dom.window.open).toHaveBeenCalledTimes(2);
      for (const call of (dom.window.open as ReturnType<typeof vi.fn>).mock
        .calls) {
        expect(call[0]).toBe("/play");
        expect(call[1]).toBe("_blank");
        // No window features: a normal foreground tab, not an independent popup window.
        expect(call).toHaveLength(2);
      }
      // In iframe mode the same-origin /play page owns the handshake; we never post to it here.
      expect(playTab.postMessage).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("navigates to the V2 protocol URL and falls back to /client when the page keeps focus", () => {
    vi.useFakeTimers();
    try {
      const { dom, root, restore } = mount({ getAccountStatus: vi.fn() });
      try {
        dom.window.open = vi.fn();
        root
          .querySelector<HTMLButtonElement>("#accounts-launch-v2")!
          .click();
        const openMock = dom.window.open as ReturnType<typeof vi.fn>;
        expect(openMock).toHaveBeenCalledTimes(1);
        expect(openMock).toHaveBeenLastCalledWith(
          "web+lastro://launch",
          "_self",
        );
        // 未安装：协议无响应，本页保持焦点，超时后跳安装教程页。
        vi.advanceTimersByTime(2000);
        expect(openMock).toHaveBeenCalledTimes(2);
        expect(openMock).toHaveBeenLastCalledWith("/client", "_self");
      } finally {
        restore();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the page put when the IWA window takes focus (client installed)", () => {
    vi.useFakeTimers();
    try {
      const { dom, root, restore } = mount({ getAccountStatus: vi.fn() });
      try {
        dom.window.open = vi.fn();
        root
          .querySelector<HTMLButtonElement>("#accounts-launch-v2")!
          .click();
        // 已安装：客户端窗口夺走焦点，本页触发 blur。
        dom.window.dispatchEvent(new dom.window.Event("blur"));
        vi.advanceTimersByTime(2000);
        const openMock = dom.window.open as ReturnType<typeof vi.fn>;
        expect(openMock).toHaveBeenCalledTimes(1);
      } finally {
        restore();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("remembers the fullscreen-popup preference across mounts", () => {
    // Both mounts must share one localStorage, so drive a single JSDOM manually.
    const dom = new JSDOM("<main></main>", {
      url: "http://localhost/accounts",
    });
    const previousDocument = globalThis.document;
    const previousWindow = (globalThis as { window?: unknown }).window;
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: dom.window.document,
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: dom.window,
    });
    try {
      const first = dom.window.document.createElement("div");
      dom.window.document.body.appendChild(first);
      mountAccountsPage(first, { getAccountStatus: vi.fn() } as never);
      const toggle = first.querySelector<HTMLInputElement>(
        "#accounts-launch-popup",
      )!;
      toggle.checked = true;
      toggle.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      expect(dom.window.localStorage.getItem("lastro.launch.popup.v1")).toBe(
        "1",
      );

      const second = dom.window.document.createElement("div");
      dom.window.document.body.appendChild(second);
      mountAccountsPage(second, { getAccountStatus: vi.fn() } as never);
      expect(
        second.querySelector<HTMLInputElement>("#accounts-launch-popup")!
          .checked,
      ).toBe(true);
    } finally {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: previousDocument,
      });
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: previousWindow,
      });
    }
  });

  it("when the popup option is on, opens a fullscreen game window and handshakes until ready", async () => {
    const { dom, root, restore } = mount({ getAccountStatus: vi.fn() });
    const postMessage = vi.fn();
    const popup = { postMessage, closed: false };
    dom.window.open = vi.fn(() => popup as unknown as Window);
    const toggle = root.querySelector<HTMLInputElement>(
      "#accounts-launch-popup",
    )!;
    toggle.checked = true;
    // 启动逻辑读取 localStorage 中的偏好，勾选需派发 change 才会写入。
    toggle.dispatchEvent(new dom.window.Event("change"));
    try {
      root.querySelector<HTMLButtonElement>("#accounts-launch-v1")!.click();
      expect(dom.window.open).toHaveBeenCalledTimes(1);
      const call = (dom.window.open as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect(call[0]).toBe("https://game.lastro.cn/ro/api.html?70.84");
      expect(call[1]).toBe("_blank");
      expect(String(call[2])).toContain("width=");
      expect(String(call[2])).toContain("height=");

      await wait(250);
      expect(postMessage).toHaveBeenCalled();
      const [config, targetOrigin] = postMessage.mock.calls[0]!;
      expect(targetOrigin).toBe("*");
      expect(config).toMatchObject({
        application: "Online",
        servers: "data/clientinfo.xml",
        remoteClient: "/ro/client_re/",
        version: 70.84,
        ClientVer: 5,
        development: false,
        saveFiles: true,
        skipServerList: true,
        skipIntro: true,
        plugins: { IntroMessagePc: {}, LoadingDonate: {} },
      });

      const callsBeforeReady = postMessage.mock.calls.length;
      dom.window.dispatchEvent(
        new dom.window.MessageEvent("message", {
          origin: "https://game.lastro.cn",
          source: popup as unknown as Window,
          data: "ready",
        }),
      );
      await wait(250);
      expect(postMessage.mock.calls.length).toBe(callsBeforeReady);
    } finally {
      restore();
    }
  });

  it("stops the popup handshake when the window closes and warns when opening is blocked", async () => {
    const { dom, root, restore } = mount({ getAccountStatus: vi.fn() });
    const postMessage = vi.fn();
    const popup = { postMessage, closed: false };
    dom.window.open = vi.fn(() => popup as unknown as Window);
    const toggle = root.querySelector<HTMLInputElement>(
      "#accounts-launch-popup",
    )!;
    toggle.checked = true;
    toggle.dispatchEvent(new dom.window.Event("change"));
    try {
      root.querySelector<HTMLButtonElement>("#accounts-launch-v1")!.click();
      await wait(250);
      const callsBeforeClose = postMessage.mock.calls.length;
      expect(callsBeforeClose).toBeGreaterThan(0);
      popup.closed = true;
      await wait(250);
      expect(postMessage.mock.calls.length).toBe(callsBeforeClose);
    } finally {
      restore();
    }

    const blocked = mount({ getAccountStatus: vi.fn() });
    blocked.dom.window.open = vi.fn(() => null);
    try {
      blocked.root
        .querySelector<HTMLButtonElement>("#accounts-launch-v1")!
        .click();
      expect(
        blocked.root.querySelector("#accounts-status")?.textContent,
      ).toContain("弹出窗口");
    } finally {
      blocked.restore();
    }
  });

  it("shows the empty state for new visitors without calling the API", () => {
    const api = { getAccountStatus: vi.fn() };
    const { root, restore } = mount(api);
    try {
      expect(root.querySelector<HTMLElement>("#accounts-empty")!.hidden).toBe(
        false,
      );
      expect(root.querySelector<HTMLElement>("#accounts-grid")!.hidden).toBe(
        true,
      );
      expect(root.querySelector("#accounts-summary")?.textContent).toContain(
        "共 0 个账号",
      );
      expect(
        root.querySelector<HTMLButtonElement>("#accounts-refresh-all")!
          .disabled,
      ).toBe(true);
      expect(api.getAccountStatus).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("saves a new account to localStorage, renders a card, and fetches its status", async () => {
    const api = { getAccountStatus: vi.fn().mockResolvedValue(ONLINE_PAYLOAD) };
    const { dom, root, storage, restore } = mount(api);
    try {
      root.querySelector<HTMLButtonElement>("#accounts-add")!.click();
      expect(root.querySelector<HTMLElement>("#account-modal")!.hidden).toBe(
        false,
      );
      root.querySelector<HTMLInputElement>("#account-label")!.value =
        "我的商人号";
      root.querySelector<HTMLInputElement>("#account-userid")!.value =
        "testbot";
      root.querySelector<HTMLInputElement>("#account-password")!.value =
        "pw123";
      root
        .querySelector("#account-form")!
        .dispatchEvent(
          new dom.window.Event("submit", { bubbles: true, cancelable: true }),
        );
      await flush();
      await flush();
      const stored = JSON.parse(
        storage.getItem("lastro.accounts.v1")!,
      ) as Array<{ id: string; password: string; nid: number; label: string }>;
      expect(stored).toEqual([
        {
          id: "testbot",
          password: "pw123",
          nid: 5,
          label: "我的商人号",
          addedAt: FIXED_NOW,
        },
      ]);
      expect(api.getAccountStatus).toHaveBeenCalledWith("testbot", "pw123", 5);
      const card = root.querySelector('[data-account-card="5:testbot"]')!;
      expect(card.querySelector(".acc-stamp")?.textContent).toBe("运行中");
      expect(card.querySelector(".acc-label")?.textContent).toContain(
        "我的商人号",
      );
      expect(card.querySelector(".acc-server")?.textContent).toBe("二转");
      expect(card.querySelector(".acc-id small")?.textContent).toBe("testbot");
      expect(card.querySelector(".acc-char")?.textContent).toBe("暴力男团");
      expect(card.querySelector(".acc-levels")?.textContent).toContain("99");
      expect(card.querySelector(".acc-levels")?.textContent).toContain("70");
      expect(card.querySelector(".chip--map")?.textContent).toContain(
        "cmd_fild04",
      );
      expect(
        card.querySelector(".chip:not(.chip--gain):not(.chip--map)")
          ?.textContent,
      ).toContain("在线 295 min");
      expect(card.querySelectorAll(".gauge-track")).toHaveLength(5);
      expect(
        card
          .querySelector(".gauge-fill--weight")
          ?.closest(".gauge")
          ?.querySelector(".gauge-value")?.textContent,
      ).toBe("21.6%");
      expect(card.querySelector(".account-updated")?.textContent).toContain(
        "3 分钟前",
      );
      expect(root.querySelector<HTMLElement>("#account-modal")!.hidden).toBe(
        true,
      );
    } finally {
      restore();
    }
  });

  it("defaults the modal to the second-job server", () => {
    const { root, restore } = mount({ getAccountStatus: vi.fn() });
    try {
      root.querySelector<HTMLButtonElement>("#accounts-add")!.click();
      expect(
        root.querySelector<HTMLInputElement>(
          'input[name="account-nid"]:checked',
        )?.value,
      ).toBe("5");
      expect(
        root.querySelectorAll(".account-server-option"),
      ).toHaveLength(3);
    } finally {
      restore();
    }
  });

  it("queries and stores the server selected in the modal", async () => {
    const api = {
      getAccountStatus: vi.fn().mockResolvedValue({ state: "offline" }),
    };
    const { dom, root, storage, restore } = mount(api);
    try {
      root.querySelector<HTMLButtonElement>("#accounts-add")!.click();
      root.querySelector<HTMLInputElement>(
        'input[name="account-nid"][value="3"]',
      )!.checked = true;
      root.querySelector<HTMLInputElement>("#account-userid")!.value = "dragon";
      root.querySelector<HTMLInputElement>("#account-password")!.value = "pw";
      root
        .querySelector("#account-form")!
        .dispatchEvent(
          new dom.window.Event("submit", { bubbles: true, cancelable: true }),
        );
      await flush();
      await flush();
      expect(api.getAccountStatus).toHaveBeenCalledWith("dragon", "pw", 3);
      const stored = JSON.parse(storage.getItem("lastro.accounts.v1")!) as Array<{
        id: string;
        nid: number;
      }>;
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ id: "dragon", nid: 3 });
      const card = root.querySelector('[data-account-card="3:dragon"]')!;
      expect(card.querySelector(".acc-server")?.textContent).toBe("三转");
      expect(card.querySelector(".acc-stamp")?.textContent).toBe("已离线");
    } finally {
      restore();
    }
  });

  it("shows valid phone battery readings below SP only for three-turn accounts", async () => {
    const api = {
      getAccountStatus: vi.fn(async (id: string) => {
        if (id === "missing") return ONLINE_PAYLOAD;
        const bpower = id === "empty" ? "" : id === "zero" ? 0 : "68";
        return { ...ONLINE_PAYLOAD, data: { ...ONLINE_PAYLOAD.data, bpower } };
      }),
    };
    const accounts = [
      { id: "testbot", nid: 3 },
      { id: "testbot", nid: 5 },
      { id: "testbot", nid: 6 },
      { id: "missing", nid: 3 },
      { id: "empty", nid: 3 },
      { id: "zero", nid: 3 },
    ].map((account) => ({ ...account, password: "p", addedAt: 1 }));
    const { root, restore } = mount(api, accounts);
    try {
      await flush();
      const batterySelector = '[role="progressbar"][aria-label="手机电量"]';
      const battery = root.querySelector(`[data-account-card="3:testbot"] ${batterySelector}`);
      const gauge = battery?.closest(".gauge");
      expect(gauge?.previousElementSibling?.querySelector(".gauge-label")?.textContent).toBe("SP");
      expect(battery?.getAttribute("aria-valuenow")).toBe("68");
      expect(gauge?.querySelector(".gauge-value")?.textContent).toBe("68 / 100");
      const emptyBattery = root.querySelector(`[data-account-card="3:zero"] ${batterySelector}`);
      expect(emptyBattery?.closest(".gauge")?.querySelector(".gauge-value")?.textContent).toBe("0 / 100");
      expect(root.querySelectorAll(batterySelector)).toHaveLength(2);
    } finally {
      restore();
    }
  });

  it("keeps the same account id on two servers and rejects within-server duplicates", async () => {
    const api = {
      getAccountStatus: vi.fn().mockResolvedValue({ state: "offline" }),
    };
    const { dom, root, storage, restore } = mount(api, [
      { id: "testbot", password: "p", addedAt: 1, nid: 5 },
    ]);
    try {
      await flush();
      root.querySelector<HTMLButtonElement>("#accounts-add")!.click();
      root.querySelector<HTMLInputElement>(
        'input[name="account-nid"][value="6"]',
      )!.checked = true;
      root.querySelector<HTMLInputElement>("#account-userid")!.value =
        "testbot";
      root.querySelector<HTMLInputElement>("#account-password")!.value = "p";
      root
        .querySelector("#account-form")!
        .dispatchEvent(
          new dom.window.Event("submit", { bubbles: true, cancelable: true }),
        );
      await flush();
      await flush();
      const stored = JSON.parse(storage.getItem("lastro.accounts.v1")!) as Array<{
        id: string;
        nid: number;
      }>;
      expect(stored.map((entry) => `${entry.nid}:${entry.id}`)).toEqual([
        "5:testbot",
        "6:testbot",
      ]);
      expect(
        root.querySelector(
          '[data-account-card="6:testbot"] .acc-server',
        )?.textContent,
      ).toBe("App服");

      root.querySelector<HTMLButtonElement>("#accounts-add")!.click();
      root.querySelector<HTMLInputElement>(
        'input[name="account-nid"][value="6"]',
      )!.checked = true;
      root.querySelector<HTMLInputElement>("#account-userid")!.value =
        "testbot";
      root.querySelector<HTMLInputElement>("#account-password")!.value = "p";
      root
        .querySelector("#account-form")!
        .dispatchEvent(
          new dom.window.Event("submit", { bubbles: true, cancelable: true }),
        );
      expect(
        root.querySelector("#account-modal-status")?.textContent,
      ).toContain("已经添加到App服");
      expect(JSON.parse(storage.getItem("lastro.accounts.v1")!)).toHaveLength(
        2,
      );
    } finally {
      restore();
    }
  });

  it("loads stored accounts on mount, escapes upstream content, and maps offline/auth_failed states", async () => {
    const api = {
      getAccountStatus: vi
        .fn()
        .mockResolvedValueOnce({
          ...ONLINE_PAYLOAD,
          data: { ...ONLINE_PAYLOAD.data, name: "<img src=x onerror=bad()>" },
        })
        .mockResolvedValueOnce({ state: "offline" })
        .mockResolvedValueOnce({ state: "auth_failed" }),
    };
    const seed = [
      { id: "acc1", password: "p1", addedAt: 1 },
      { id: "acc2", password: "p2", addedAt: 2 },
      { id: "acc3", password: "p3", addedAt: 3 },
    ];
    const { root, restore } = mount(api, seed);
    try {
      expect(api.getAccountStatus).toHaveBeenCalledTimes(3);
      await flush();
      await flush();
      const card1 = root.querySelector('[data-account-card="5:acc1"]')!;
      expect(card1.querySelector(".acc-char")?.textContent).toBe(
        "<img src=x onerror=bad()>",
      );
      expect(card1.querySelector("img")).toBeNull();
      expect(
        root.querySelector('[data-account-card="5:acc2"] .acc-stamp')
          ?.textContent,
      ).toBe("已离线");
      expect(
        root.querySelector('[data-account-card="5:acc3"] .acc-stamp')
          ?.textContent,
      ).toBe("密码错误");
    } finally {
      restore();
    }
  });

  it("tests credentials from the modal without saving them", async () => {
    const api = {
      getAccountStatus: vi.fn().mockResolvedValue({ state: "auth_failed" }),
    };
    const { root, storage, restore } = mount(api);
    try {
      root.querySelector<HTMLButtonElement>("#accounts-add")!.click();
      root.querySelector<HTMLInputElement>("#account-userid")!.value = "ghost";
      root.querySelector<HTMLInputElement>("#account-password")!.value =
        "wrong";
      root.querySelector<HTMLButtonElement>("#account-test")!.click();
      await flush();
      await flush();
      const status = root.querySelector("#account-modal-status")!;
      expect(status.textContent).toContain("账号或密码不正确");
      expect(status.className).toContain("is-error");
      expect(storage.getItem("lastro.accounts.v1")).toBeNull();
      expect(root.querySelectorAll("[data-account-card]")).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("rejects duplicate account ids and missing fields", async () => {
    const api = { getAccountStatus: vi.fn().mockResolvedValue(ONLINE_PAYLOAD) };
    const { dom, root, storage, restore } = mount(api, [
      { id: "testbot", password: "p", addedAt: 1 },
    ]);
    try {
      await flush();
      root.querySelector<HTMLButtonElement>("#accounts-add")!.click();
      root.querySelector<HTMLInputElement>("#account-userid")!.value =
        "testbot";
      root.querySelector<HTMLInputElement>("#account-password")!.value = "p";
      root
        .querySelector("#account-form")!
        .dispatchEvent(
          new dom.window.Event("submit", { bubbles: true, cancelable: true }),
        );
      expect(
        root.querySelector("#account-modal-status")?.textContent,
      ).toContain("已经添加到二转");
      expect(JSON.parse(storage.getItem("lastro.accounts.v1")!)).toHaveLength(
        1,
      );
      root.querySelector<HTMLInputElement>("#account-userid")!.value = "";
      root
        .querySelector("#account-form")!
        .dispatchEvent(
          new dom.window.Event("submit", { bubbles: true, cancelable: true }),
        );
      expect(
        root.querySelector("#account-modal-status")?.textContent,
      ).toContain("请先填写账号和密码");
    } finally {
      restore();
    }
  });

  it("deletes an account only after the two-step confirm", async () => {
    const api = {
      getAccountStatus: vi.fn().mockResolvedValue({ state: "offline" }),
    };
    const { root, storage, restore } = mount(api, [
      { id: "acc1", password: "p1", addedAt: 1 },
    ]);
    try {
      await flush();
      await flush();
      const deleteButton = root.querySelector<HTMLButtonElement>(
        '[data-delete="5:acc1"]',
      )!;
      deleteButton.click();
      expect(
        root.querySelector('[data-delete="5:acc1"]')?.textContent,
      ).toContain("确认删除");
      expect(JSON.parse(storage.getItem("lastro.accounts.v1")!)).toHaveLength(
        1,
      );
      root.querySelector<HTMLButtonElement>('[data-delete="5:acc1"]')!.click();
      expect(root.querySelector('[data-account-card="5:acc1"]')).toBeNull();
      expect(storage.getItem("lastro.accounts.v1")).toBe("[]");
      expect(root.querySelector<HTMLElement>("#accounts-empty")!.hidden).toBe(
        false,
      );
    } finally {
      restore();
    }
  });

  it("shows an error card when the query fails", async () => {
    const api = {
      getAccountStatus: vi
        .fn()
        .mockRejectedValue(new ApiError(502, "无法连接 LastRO 官方服务器，请稍后再试", "upstream_unavailable")),
    };
    const { root, restore } = mount(api, [
      { id: "acc1", password: "p1", addedAt: 1 },
    ]);
    try {
      await flush();
      await flush();
      const card = root.querySelector('[data-account-card="5:acc1"]')!;
      expect(card.querySelector(".acc-stamp")?.textContent).toBe("查询失败");
      expect(card.querySelector(".acc-note--warn")?.textContent).toContain(
        "LastRO 官方接口暂时无法提供账号状态",
      );
    } finally {
      restore();
    }
  });

  it("reports only the monitored account count to analytics on mount", () => {
    const trackMock = vi.mocked(track);
    trackMock.mockClear();
    const api = {
      getAccountStatus: vi.fn().mockResolvedValue({ state: "offline" }),
    };
    const { restore } = mount(api, [
      { id: "acc1", password: "p1", addedAt: 1 },
      { id: "acc2", password: "p2", addedAt: 2 },
      { id: "acc3", password: "p3", addedAt: 3 },
    ]);
    try {
      expect(trackMock).toHaveBeenCalledExactlyOnceWith("accounts_usage", {
        account_count: 3,
      });
      // 断言上报参数里不含任何账号标识信息
      const params = trackMock.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(Object.keys(params)).toEqual(["account_count"]);
    } finally {
      restore();
    }
  });

  it("does not report analytics when no account is stored", () => {
    const trackMock = vi.mocked(track);
    trackMock.mockClear();
    const { restore } = mount({ getAccountStatus: vi.fn() });
    try {
      expect(trackMock).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });
});
