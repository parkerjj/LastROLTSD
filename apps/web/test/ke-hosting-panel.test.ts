import { JSDOM } from "jsdom";
import type { DeathApi, DeathReport } from "../src/ke-death-report";
import { AuthApiError } from "../src/auth/api";
import { describe, expect, it, vi } from "vitest";
import {
  mountHostingPanel,
  type HostableCharacter,
  type HostedEligibility,
  type HostedItem,
  type HostingApi,
  type HostingStore,
} from "../src/ke-hosting-panel";

const NOW = Date.UTC(2026, 10, 6, 4, 0);
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const ELIGIBLE: HostedEligibility = { eligible: true, slots: 3, has_hosting: true, hosting_expires_at: NOW + 20 * 86_400_000, cap: 3, hosted_count: 1 };

function item(overrides: Partial<HostedItem> = {}): HostedItem {
  return {
    id: "i-1", char_name: "暴力男团", nid: 5, aid: 1000001, cid: 2000002, desired: "running", phase: "running",
    stop_reason: null, disabled_reason: null, retry_at: null, agent: "vps-1", status_at: NOW - 3 * 60_000,
    status: {
      v: 1, ai: "auto", world_ready: true,
      character: { name: "暴力男团", base_level: 99, job_level: 70, job_id: 4016 },
      vitals: { hp: 6850, hp_max: 6999, sp: 581, sp_max: 700, weight: 11490, weight_max: 53300, zeny: 1234567 },
      map: { name: "cmd_fild04", x: 112, y: 87 },
    },
    ...overrides,
  };
}

function setup(options: {
  state?: ReturnType<HostingStore["getState"]>;
  eligibility?: HostedEligibility;
  items?: HostedItem[];
  characters?: HostableCharacter[];
  pollMs?: number;
} = {}) {
  const dom = new JSDOM('<main id="app"></main>', { url: "http://localhost/accounts" });
  const previous = { document: globalThis.document, window: (globalThis as { window?: unknown }).window };
  Object.defineProperty(globalThis, "document", { configurable: true, value: dom.window.document });
  Object.defineProperty(globalThis, "window", { configurable: true, value: dom.window });
  const items = { current: options.items ?? [item()] };
  const api: HostingApi = {
    load: vi.fn(async () => ({ eligibility: options.eligibility ?? ELIGIBLE, items: items.current })),
    characters: vi.fn(async () => options.characters ?? []),
    create: vi.fn(async () => ({ id: "i-2" })),
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    syncConfig: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  };
  let listener: ((state: ReturnType<HostingStore["getState"]>) => void) | null = null;
  let state = options.state ?? ({ status: "active", user: { id: "42" }, expiresAt: 0, mailAvailability: null } as never);
  const store: HostingStore = {
    getState: () => state,
    subscribe: (next) => { listener = next; return () => { listener = null; }; },
  };
  const root = dom.window.document.querySelector<HTMLElement>("#app")!;
  const dispose = mountHostingPanel(root, api, store, { now: () => NOW, ...(options.pollMs ? { pollMs: options.pollMs } : {}) });
  const restore = () => {
    dispose();
    Object.defineProperty(globalThis, "document", { configurable: true, value: previous.document });
    Object.defineProperty(globalThis, "window", { configurable: true, value: previous.window });
  };
  return { dom, root, api, items, restore, emit: (next: ReturnType<HostingStore["getState"]>) => { state = next; listener?.(next); } };
}

function click(dom: JSDOM, selector: string): void {
  dom.window.document.querySelector<HTMLElement>(selector)!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
}

describe("KE 监控台：管理员操作的显示", () => {
  const cardOf = async (overrides: Partial<HostedItem>) => {
    const { root, restore } = setup({ items: [item(overrides)] });
    await flush();
    const card = root.querySelector<HTMLElement>("[data-kc-card]")!;
    restore();
    return card;
  };

  it("管理员停止：说明原因，用户仍可重新启动", async () => {
    const card = await cardOf({ desired: "stopped", phase: "stopped", stop_reason: "admin", status: null, status_at: null });
    expect(card.textContent).toContain("管理员停止了托管，你可以重新启动。");
    expect(card.querySelector("[data-kc-start]")).not.toBeNull();
  });

  it.each(["stopped", "stopping"])("管理员停用（%s）：显示原因，不能启动也不能删除，原因里的 HTML 不执行", async (phase) => {
    const card = await cardOf({ desired: "stopped", phase, stop_reason: "disabled", disabled_reason: "扰乱市场<img src=x>" });
    expect(card.textContent).toContain("管理员已停用这个角色：扰乱市场<img src=x>");
    expect(card.querySelector("img, [data-kc-start], [data-kc-delete]")).toBeNull();
  });

  it.each([null, item().status])("换服务器期间说明会自动继续", async (status) => {
    const card = await cardOf({ phase: "migrating", status });
    expect(card.textContent).toContain("正在换到另一台服务器，完成后会自动继续挂机。");
  });
});

describe("KE 监控台：离线挂机面板", () => {
  it("未登录时只提示登录，不请求托管接口", async () => {
    const { root, api, restore } = setup({ state: { status: "anonymous" } });
    await flush();
    expect(root.textContent).toContain("登录后管理离线挂机");
    expect(root.querySelector("[data-open-login]")).not.toBeNull();
    expect(api.load).not.toHaveBeenCalled();
    restore();
  });

  it("展示开通状态、额度与运行中角色的最近状态", async () => {
    const { root, restore } = setup();
    await flush();
    const text = root.textContent ?? "";
    expect(text).toContain("已开通");
    expect(text).toContain("2026-11-26 到期");
    expect(text).toContain("1 / 3");
    expect(text).toContain("暴力男团");
    expect(text).toContain("运行中");
    expect(text).toContain("cmd_fild04 (112, 87)");
    expect(text).toContain("1,234,567 z");
    expect(text).toContain("3 分钟前更新");
    expect(root.querySelector(".kc-upsell")).toBeNull();
    restore();
  });

  const STATS = {
    elapsed_ms: 6 * 3_600_000 + 12 * 60_000, kills: 1284, deaths: 2, zeny_net: 1_268_400, zeny_per_hour: 204_000,
    base_exp_gained: 4_200_000, job_exp_gained: 1_100_000, base_exp_per_hour: 680_000, job_exp_per_hour: 180_000,
    item_kinds: 57, item_count: 3402, important_cards: 3, important_equips: 4,
    important: [
      { id: 4036, name: "剑鱼卡片", kind: "card", count: 1 },
      { id: 4040, name: "骷髅士兵卡片", kind: "card", count: 2 },
      { id: 2101, name: "皮靴[1]", kind: "equip", count: 3 },
      { id: 2201, name: "铁手套", kind: "equip", count: 1 },
    ],
    top_items: [{ id: 909, name: "胶质物", count: 117 }, { id: 511, name: "青草", count: 96 }],
    top_monsters: [{ name: "波利", count: 412 }, { name: "蚊子", count: 268 }],
  };
  const withStats = () => item({ status: { ...item().status as object, stats: STATS } });

  it("有挂机统计时收起一行摘要：击杀、道具、Zeny 变化，以及卡片和装备的数量", async () => {
    const { root, restore } = setup({ items: [withStats()] });
    await flush();
    const summary = root.querySelector(".kc-run-summary")?.textContent ?? "";
    expect(summary).toContain("击杀 1,284");
    expect(summary).toContain("道具 3,402");
    expect(summary).toContain("Zeny +1,268,400");
    expect(root.querySelector(".kc-run-badges")?.textContent).toContain("卡片 ×3");
    expect(root.querySelector(".kc-run-badges")?.textContent).toContain("装备 ×4");
    expect(root.querySelector(".kc-run-detail")).toBeNull();
    restore();
  });

  it("点击展开看重要掉落、掉落最多、击杀排行和经验，再点收起；重新读取后保持展开", async () => {
    const { dom, root, restore } = setup({ items: [withStats()] });
    await flush();
    click(dom, '[data-kc-run="i-1"]');
    const detail = root.querySelector(".kc-run-detail")?.textContent ?? "";
    expect(detail).toContain("剑鱼卡片");
    expect(detail).toContain("×2");
    expect(detail).toContain("皮靴[1]");
    expect(detail).toContain("胶质物");
    expect(detail).toContain("×117");
    expect(detail).toContain("波利");
    expect(detail).toContain("412");
    expect(detail).toContain("6 时 12 分");
    expect(detail).toContain("Base 经验");
    expect(detail).toContain("68 万/时");
    expect(detail).toContain("死亡");
    expect(detail).toContain("本次托管启动");
    click(dom, "[data-kc-reload]");
    await flush();
    expect(root.querySelector(".kc-run-detail")).not.toBeNull();
    click(dom, '[data-kc-run="i-1"]');
    expect(root.querySelector(".kc-run-detail")).toBeNull();
    restore();
  });

  it("没有 stats 的旧快照不显示统计区；Zeny 变化为负数时带负号", async () => {
    const { root, restore } = setup();
    await flush();
    expect(root.querySelector(".kc-run")).toBeNull();
    restore();
    const negative = setup({ items: [item({ status: { ...item().status as object, stats: { ...STATS, zeny_net: -5000 } } })] });
    await flush();
    expect(negative.root.querySelector(".kc-run-summary")?.textContent).toContain("Zeny -5,000");
    negative.restore();
  });

  const BUY = "/ke/buy?plan=hosting";
  const NO_HOSTING: HostedEligibility = { eligible: false, slots: 1, has_hosting: false, hosting_expires_at: null, cap: 0, hosted_count: 0 };

  it("没有离线挂机功能时，所有死胡同都变成指向购买页的入口，不再只有灰掉的按钮", async () => {
    const { root, restore } = setup({ eligibility: NO_HOSTING, items: [] });
    await flush();
    // 顶部横幅、工具栏、空状态、顶部“未开通”小方块，四处都能直接去开通。
    expect(root.querySelector<HTMLAnchorElement>(".kc-upsell a")?.getAttribute("href")).toBe(BUY);
    expect(root.querySelector<HTMLAnchorElement>(".kc-upsell a")?.textContent).toContain("立即开通");
    expect(root.querySelector<HTMLAnchorElement>(".accounts-toolbar a[href]")?.getAttribute("href")).toBe(BUY);
    expect(root.querySelector<HTMLAnchorElement>(".kc-empty a")?.getAttribute("href")).toBe(BUY);
    expect(root.querySelector<HTMLAnchorElement>(".kc-stat a")?.getAttribute("href")).toBe(BUY);
    expect(root.textContent).toContain("未开通");
    // 没有资格时不能添加角色，也不再放一个灰掉、点了没反应的按钮。
    expect(root.querySelector("button[data-kc-open-dialog]")).toBeNull();
    restore();
  });

  it("离线挂机到期后，文案是“续费”而不是“开通”", async () => {
    const expired: HostedEligibility = { ...NO_HOSTING, hosting_expires_at: NOW - 3 * 86_400_000 };
    const { root, restore } = setup({ eligibility: expired, items: [] });
    await flush();
    const upsell = root.querySelector(".kc-upsell")?.textContent ?? "";
    expect(upsell).toContain("已到期");
    expect(root.querySelector(".kc-upsell a")?.textContent).toContain("立即续费");
    expect(root.querySelector(".accounts-toolbar a[href]")?.textContent).toContain("续费");
    expect(root.querySelector<HTMLAnchorElement>(".kc-upsell a")?.getAttribute("href")).toBe(BUY);
    restore();
  });

  it("因到期被自动停止的实例，提示里直接带“去续费”入口；有资格时不出现购买入口", async () => {
    const stopped = item({ id: "i-3", desired: "stopped", phase: "stopped", stop_reason: "no-hosting-entitlement", status: null, status_at: null });
    const lapsed = setup({ eligibility: { ...NO_HOSTING, hosting_expires_at: NOW - 86_400_000 }, items: [stopped] });
    await flush();
    expect(lapsed.root.querySelector<HTMLAnchorElement>(".kc-hint a")?.getAttribute("href")).toBe(BUY);
    expect(lapsed.root.querySelector(".kc-hint a")?.textContent).toContain("去续费");
    lapsed.restore();
    const active = setup();
    await flush();
    expect(active.root.querySelector(".kc-upsell")).toBeNull();
    expect(active.root.querySelector(".accounts-toolbar a[href]")).toBeNull();
    expect(active.root.querySelector(".kc-stat a")).toBeNull();
    active.restore();
  });

  it("没有资格时点启动被拒绝，提示后面带上开通入口", async () => {
    const stopped = item({ id: "i-3", desired: "stopped", phase: "stopped", stop_reason: null, status: null, status_at: null });
    const { dom, root, api, restore } = setup({ eligibility: NO_HOSTING, items: [stopped] });
    (api.start as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new AuthApiError(403, "KE_HOSTING_ENTITLEMENT_REQUIRED", "账号没有离线挂机资格"));
    await flush();
    click(dom, '[data-kc-start="i-3"]');
    await flush();
    expect(root.querySelector(".kc-notice")?.textContent).toContain("账号没有离线挂机资格");
    expect(root.querySelector<HTMLAnchorElement>(".kc-notice a")?.getAttribute("href")).toBe(BUY);
    restore();
  });

  it("停止、启动都会调用接口并重新读取；删除需要二次确认且只对已停止的实例出现", async () => {
    const { dom, root, api, items, restore } = setup({
      items: [item(), item({ id: "i-3", char_name: "法师小号", desired: "stopped", phase: "stopped", stop_reason: "no-hosting-entitlement", status: null, status_at: null })],
    });
    await flush();
    expect(root.querySelector('[data-kc-delete="i-1"]')).toBeNull();
    expect(root.textContent).toContain("离线挂机已到期或不可用");

    click(dom, '[data-kc-stop="i-1"]');
    await flush();
    expect(api.stop).toHaveBeenCalledWith("i-1");
    expect(api.load).toHaveBeenCalledTimes(2);

    click(dom, '[data-kc-start="i-3"]');
    await flush();
    expect(api.start).toHaveBeenCalledWith("i-3");

    items.current = [item({ id: "i-3", desired: "stopped", phase: "stopped", stop_reason: "user", status: null, status_at: null })];
    click(dom, '[data-kc-reload]');
    await flush();
    click(dom, '[data-kc-delete="i-3"]');
    expect(api.remove).not.toHaveBeenCalled();
    expect(root.textContent).toContain("确认删除？");
    click(dom, '[data-kc-delete="i-3"]');
    await flush();
    expect(api.remove).toHaveBeenCalledWith("i-3");
    restore();
  });

  it("启动 / 停止后处于过渡状态时自动重新读取，稳定后停止轮询", async () => {
    const { dom, root, api, items, restore } = setup({
      items: [item({ id: "i-3", desired: "stopped", phase: "stopped", stop_reason: "user", status: null, status_at: null })],
      pollMs: 5,
    });
    await flush();
    expect(api.load).toHaveBeenCalledTimes(1);

    items.current = [item({ id: "i-3", desired: "running", phase: "queued", status: null, status_at: null })];
    click(dom, '[data-kc-start="i-3"]');
    await flush();
    expect(root.textContent).toContain("排队中");

    items.current = [item({ id: "i-3", desired: "running", phase: "starting", status: null, status_at: null })];
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(root.textContent).toContain("启动中");

    items.current = [item({ id: "i-3" })];
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(root.textContent).toContain("运行中");

    const settled = (api.load as ReturnType<typeof vi.fn>).mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(api.load).toHaveBeenCalledTimes(settled);
    restore();
  });

  it("打开添加对话框时暂停轮询，避免清掉正在输入的内容", async () => {
    const { dom, api, items, restore } = setup({
      items: [item({ phase: "stopping", desired: "stopped" })],
      characters: [{ aid: 1, cid: 2, nid: 5, char_name: "新角色", job_id: null, map_name: null, last_seen_at: NOW }],
      pollMs: 5,
    });
    await flush();
    click(dom, "[data-kc-open-dialog]");
    await flush();
    const before = (api.load as ReturnType<typeof vi.fn>).mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(api.load).toHaveBeenCalledTimes(before);
    restore();
  });

  it("运行中的实例有“同步并重载配置”按钮，点击后提交并提示 1～2 分钟生效；其它状态不出现", async () => {
    const { dom, root, api, restore } = setup({
      items: [
        item(),
        item({ id: "i-2", char_name: "排队中", desired: "running", phase: "queued", status: null, status_at: null }),
        item({ id: "i-3", char_name: "已停止", desired: "stopped", phase: "stopped", status: null, status_at: null }),
      ],
    });
    await flush();
    expect(root.querySelector('[data-kc-sync="i-1"]')).not.toBeNull();
    expect(root.querySelector('[data-kc-sync="i-2"]')).toBeNull();
    expect(root.querySelector('[data-kc-sync="i-3"]')).toBeNull();

    click(dom, '[data-kc-sync="i-1"]');
    await flush();
    expect(api.syncConfig).toHaveBeenCalledWith("i-1");
    expect(root.textContent).toContain("1～2 分钟");
    restore();
  });

  it("操作失败时显示服务端给出的中文原因", async () => {
    const { dom, root, api, restore } = setup();
    vi.mocked(api.stop).mockRejectedValueOnce(new AuthApiError(409, "KE_HOSTED_NOT_STOPPED", "请先停止托管实例"));
    await flush();
    click(dom, '[data-kc-stop="i-1"]');
    await flush();
    expect(root.querySelector(".kc-notice.is-error")?.textContent).toBe("请先停止托管实例");
    restore();
  });

  it("等待重连时说明重试时间；被顶下线的长等待也有解释", async () => {
    const { root, restore } = setup({ items: [item({ phase: "backoff", retry_at: NOW + 30 * 60_000, status: null })] });
    await flush();
    expect(root.textContent).toContain("等待重连");
    expect(root.textContent).toContain("30 分钟后自动重试");
    restore();
  });

  it("添加角色：只列出尚未登记的角色，必须填写三个密码字段，成功后刷新列表", async () => {
    const characters: HostableCharacter[] = [
      { aid: 1000001, cid: 2000002, nid: 5, char_name: "暴力男团", job_id: 4016, map_name: "cmd_fild04", last_seen_at: 1 },
      { aid: 1000001, cid: 2000003, nid: 5, char_name: "法师小号", job_id: 9, map_name: null, last_seen_at: 1 },
    ];
    const { dom, root, api, restore } = setup({ characters });
    await flush();
    click(dom, "button[data-kc-open-dialog]");
    await flush();
    const options = root.querySelectorAll<HTMLInputElement>('input[name="kc-character"]');
    expect(options).toHaveLength(1); // 暴力男团已登记
    expect(root.querySelector(".kc-char-option")?.textContent).toContain("法师小号");

    const form = root.querySelector<HTMLFormElement>("#kc-form")!;
    form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    await flush();
    expect(api.create).not.toHaveBeenCalled();
    expect(root.textContent).toContain("请填写游戏账号和游戏密码");

    root.querySelector<HTMLInputElement>("#kc-game-account")!.value = "game123";
    root.querySelector<HTMLInputElement>("#kc-game-password")!.value = "g-secret";
    root.querySelector<HTMLInputElement>("#kc-current-password")!.value = "site-secret";
    root.querySelector<HTMLFormElement>("#kc-form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    await flush();
    expect(api.create).toHaveBeenCalledWith({
      nid: 5, aid: 1000001, cid: 2000003, charName: "法师小号",
      gameAccount: "game123", gamePassword: "g-secret", currentPassword: "site-secret",
    });
    expect(root.querySelector("[data-kc-overlay]")).toBeNull();
    expect(root.textContent).toContain("已登记「法师小号」");
    restore();
  });

  it("登录状态变化（登出/换号）时清掉旧数据并重新读取", async () => {
    const { root, api, emit, restore } = setup();
    await flush();
    emit({ status: "anonymous" });
    await flush();
    expect(root.textContent).toContain("登录后管理离线挂机");
    expect(root.textContent).not.toContain("暴力男团");
    expect(api.load).toHaveBeenCalledTimes(1);
    restore();
  });

  describe("死亡报告", () => {
    const REPORT = {
      reportVersion: 1, id: "22-1", atMs: Date.UTC(2026, 10, 12, 6, 3), aiMode: "auto", activity: "", character: { name: "暴力男团" },
      map: { name: "pay_dun03", x: 1, y: 2 }, killer: { kind: "monster", name: "骷髅弓箭手", skillName: "二连矢", damage: 1284 },
      summary: { title: "被 骷髅弓箭手 的「二连矢」打死", reason: "r" }, cause: "teleport_no_item", causeLabel: "瞬移失败", totalDamage: 10,
      hp: { points: [{ tMs: -3000, pct: 60 }, { tMs: 0, pct: 0 }], marks: [] }, sources: [], timeline: [],
      state: { statuses: [], consumables: [] }, log: [],
      fixes: [{ id: "f1", title: "补翅膀", why: "w", from: "", to: "buyAuto x", patch: { op: "setKey" } }],
    } as unknown as DeathReport;

    function deaths(overrides: Partial<DeathApi> = {}): DeathApi {
      return {
        list: vi.fn(async () => ({
          items: [{ reportKey: "22-1", diedAt: REPORT.atMs, map: "pay_dun03", killerName: "骷髅弓箭手", skillName: "二连矢", causeLabel: "瞬移失败", fixesTotal: 1, fixesApplied: 0 }],
          stats: { last7Days: 1, perDay7: [0, 0, 0, 0, 0, 0, 1], topKiller: null, topCause: null, fixesApplied: 0, fixesTotal: 1 },
          profileName: "挂机",
        })),
        get: vi.fn(async () => ({ report: REPORT, fixesState: {} })),
        fix: vi.fn(async () => ({ f1: { status: "applied" as const, at: REPORT.atMs, revert: {} } })),
        ...overrides,
      };
    }

    it("没有死亡记录的卡片不显示「死亡记录」按钮", async () => {
      const harness = setup();
      harness.api.deaths = deaths({ list: vi.fn(async () => ({ items: [], stats: { last7Days: 0, perDay7: [0, 0, 0, 0, 0, 0, 0], topKiller: null, topCause: null, fixesApplied: 0, fixesTotal: 0 }, profileName: null })) });
      await flush();
      await flush();
      expect(harness.root.querySelector("[data-kc-deaths]")).toBeNull();
      harness.restore();
    });

    it("有记录时显示次数，点开后看到报告，点一键应用后变成已应用", async () => {
      const harness = setup();
      const api = deaths();
      harness.api.deaths = api;
      harness.emit({ status: "active", user: { id: "43" }, expiresAt: 0, mailAvailability: null } as never);
      await flush(); await flush(); await flush();
      const button = harness.root.querySelector("[data-kc-deaths]");
      expect(button?.textContent).toContain("1");
      click(harness.dom, "[data-kc-deaths]");
      await flush(); await flush(); await flush();
      expect(harness.root.textContent).toContain("被 骷髅弓箭手 的「二连矢」打死");
      click(harness.dom, '[data-kc-fix="f1"]');
      await flush(); await flush();
      expect(api.fix).toHaveBeenCalledWith("i-1", "22-1", "f1", "apply");
      expect(harness.root.textContent).toContain("已应用并重载");
      click(harness.dom, "[data-kc-death-close]");
      expect(harness.root.querySelector(".kdr")).toBeNull();
      harness.restore();
    });

    it("配置已变化（409）时提示重新查看建议，且按钮仍可用", async () => {
      const harness = setup();
      harness.api.deaths = deaths({ fix: vi.fn(async () => { throw new AuthApiError(409, "KE_CONFIG_CHANGED", "配置已变化，请重新查看建议"); }) });
      harness.emit({ status: "active", user: { id: "44" }, expiresAt: 0, mailAvailability: null } as never);
      await flush(); await flush(); await flush();
      click(harness.dom, "[data-kc-deaths]");
      await flush(); await flush(); await flush();
      click(harness.dom, '[data-kc-fix="f1"]');
      await flush(); await flush();
      expect(harness.root.textContent).toContain("配置已变化，请重新查看建议");
      expect(harness.root.querySelector('[data-kc-fix="f1"]')).not.toBeNull();
      harness.restore();
    });
  });
});
