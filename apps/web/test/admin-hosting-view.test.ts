import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import type { HostedState, InstanceView } from "../src/admin-hosting-api";
import { actionsFor, drainEstimate, drawerMarkup, filterInstances, fleetMarkup, moveTargets, reasonText, tableMarkup, tabsMarkup, TABS } from "../src/admin-hosting-view";
import { DAY, EVIL, HOUR, MIN, NOW, agentView, detailOf, instanceView, overviewOf } from "./admin-hosting-fixtures";

const dom = (html: string) => new JSDOM(`<body>${html}</body>`).window.document;
const text = (html: string) => dom(html).body.textContent!.replace(/\s+/gu, " ");
const names = new Map([["a1", "vps-1"], ["a2", "vps-2"]]);
const drawer = (instance: InstanceView, patch: Parameters<typeof detailOf>[1] = {}) =>
  drawerMarkup({ instance, detail: detailOf(instance, patch), error: null, account: null, missing: false, busy: false }, names, NOW);

describe("服务器区", () => {
  it.each([
    [{}, "在线", "20 秒前上报"],
    [{ health: "paused", accepting: false }, "在线，暂停接新", "20 秒前上报"],
    [{ health: "never", last_seen: null }, "还没有上报", ""],
    [{ health: "lost", last_seen: NOW - 7 * MIN }, "失联 7 分钟", "失联超过 33 分钟后，角色会自动转到其他服务器"],
    [{ health: "lost_frozen", frozen_reason: "majority_expired", last_seen: NOW - 40 * MIN }, "失联 40 分钟，自动转移已暂停", "半数以上服务器同时失联"],
    [{ health: "lost_frozen", frozen_reason: "no_health_evidence", last_seen: NOW - 40 * MIN }, "失联 40 分钟，自动转移已暂停", "网站近期没有收到任何心跳"],
    [{ health: "down", last_seen: NOW - 40 * MIN }, "已判定故障", "恢复上报后会自动重新上线"],
  ] as const)("%o → %s", (patch, state, extra) => {
    const html = fleetMarkup(overviewOf([], [agentView("a1", patch as never)]), NOW, false);
    expect(dom(html).querySelector(".hst-vps-state")!.textContent!.trim()).toBe(state);
    expect(text(html)).toContain(extra);
  });

  it("名额格子：每个已分配角色一格，其余是空位；上限低于已用时没有空位", () => {
    const list = [instanceView("1"), instanceView("2", { state: "backoff" }), instanceView("3", { state: "stopping" }), instanceView("9", { state: "queued", agent_id: null })];
    const page = dom(fleetMarkup(overviewOf(list, [agentView("a1", { used: 3, max_instances: 5 })]), NOW, false));
    expect([...page.querySelectorAll("button.hst-slot")].map((slot) => slot.className)).toEqual(["hst-slot is-running", "hst-slot is-backoff", "hst-slot is-moving"]);
    expect(page.querySelectorAll(".hst-slots .is-free")).toHaveLength(2);
    expect(page.querySelector(".hst-slot-caption")!.textContent).toBe("已用 3 / 5，剩 2 个空位");
    const over = dom(fleetMarkup(overviewOf(list, [agentView("a1", { used: 3, max_instances: 1 })]), NOW, false));
    expect(over.querySelectorAll(".hst-slots .is-free")).toHaveLength(0);
    expect(over.querySelector(".hst-slot-caption")!.textContent).toBe("已用 3 / 1，剩 0 个空位");
  });

  it("平均负载：5 分钟负载达到核数才标红；没有数据或服务器不在线时显示暂无", () => {
    const load = (patch: object) => dom(fleetMarkup(overviewOf([], [agentView("a1", patch)]), NOW, false)).querySelector(".hst-load")!;
    expect(load({ load: [0.1, 1.99, 3] }).querySelector(".is-high")).toBeNull();
    const high = load({ load: [0.1, 2, 0.3] });
    expect(high.querySelector(".is-high")).not.toBeNull();
    expect(high.textContent).toContain("负载已达到核数");
    expect([...high.querySelectorAll("dd")].map((item) => item.textContent)).toEqual(["0.10", "2.00", "0.30"]);
    for (const patch of [{ load: null }, { cpu_cores: null }, { health: "lost" }]) expect(load(patch).textContent).toContain("暂无");
  });

  it("失联、没有可移动的角色时不能清空；没有服务器时有提示", () => {
    const drain = (patch: object, list: InstanceView[]) => dom(fleetMarkup(overviewOf(list, [agentView("a1", { used: 1, ...patch })]), NOW, false)).querySelector<HTMLButtonElement>('[data-act="drain"]')!.disabled;
    expect(drain({}, [instanceView("1")])).toBe(false);
    expect(drain({ health: "paused" }, [instanceView("1")])).toBe(false);
    expect(drain({ health: "lost" }, [instanceView("1")])).toBe(true);
    expect(drain({}, [instanceView("1", { state: "stopping" })])).toBe(true);
    expect(text(fleetMarkup(overviewOf([], []), NOW, false))).toContain("还没有登记服务器");
  });
});

describe("角色列表", () => {
  const states: HostedState[] = ["error", "backoff", "running", "running", "queued", "starting", "stopping", "migrating", "stopped", "disabled"];
  const list = states.map((state, index) => instanceView(String(index), { state, agent_id: index % 2 ? "a1" : "a2" }));

  it("筛选标签的数量", () => {
    const counts = [...dom(tabsMarkup(list, "all")).querySelectorAll("button")].map((tab) => tab.textContent);
    expect(counts).toEqual(["全部10", "需要处理1", "运行中2", "等待重连1", "排队或切换中4", "已停止1", "已停用1"]);
    expect(TABS.map((tab) => filterInstances(list, { tab: tab.id, agent: "", query: "" }).length)).toEqual([10, 1, 2, 1, 4, 1, 1]);
  });

  it("搜索角色名、昵称、邮箱、用户编号，并可只看一台服务器", () => {
    const people = [
      instanceView("1", { char_name: "白露为霜" }), instanceView("2", { user: { id: 7, display_name: "Alice", email: "x@example.com" } }),
      instanceView("3", { user: { id: 71, display_name: "b", email: "Bob@Example.com" }, agent_id: "a2" }),
    ];
    const ids = (query: string, agent = "") => filterInstances(people, { tab: "all", agent, query }).map((item) => item.id);
    expect(ids("白露")).toEqual(["1"]);
    expect(ids(" alice ")).toEqual(["2"]);
    expect(ids("bob@example")).toEqual(["3"]);
    expect(ids("#7")).toEqual(["2"]);
    expect(ids("71")).toEqual(["3"]);
    expect(ids("", "a2")).toEqual(["3"]);
  });

  it("行内容：原因、重试时间、数据较旧、未分配", () => {
    const row = (patch: Partial<InstanceView>) => text(tableMarkup([instanceView("1", patch)], names, null, 12, NOW, false));
    expect(row({})).toContain("vps-1");
    expect(row({})).not.toContain("数据较旧");
    expect(row({ status_at: NOW - 13 * MIN })).toContain("数据较旧");
    expect(row({ state: "stopped", agent_id: null, status_at: NOW - 2 * DAY, stop_reason: "user" })).toMatch(/用户手动停止.*未分配.*2 天前/u);
    expect(row({ state: "stopped", stop_reason: "user", status_at: NOW - 2 * DAY })).not.toContain("数据较旧");
    expect(row({ state: "backoff", reason: "kicked_elsewhere", retry_at: NOW + 23 * MIN })).toContain("账号在别处登录，23 分钟后重试");
    expect(row({ state: "disabled", disabled_reason: "多次投诉" })).toContain("停用原因：多次投诉");
    expect(row({ base_level: null, job_level: null, map: null, status_at: null })).toContain("暂无");
  });

  it("只画前 N 行；没有结果时给出清除筛选；截断时提示", () => {
    expect(text(tableMarkup(list, names, null, 4, NOW, false))).toContain("再显示 6 个（共 10 个）");
    expect(dom(tableMarkup(list, names, null, 4, NOW, false)).querySelectorAll("tbody tr")).toHaveLength(4);
    expect(dom(tableMarkup([], names, null, 4, NOW, false)).querySelector('[data-act="clear"]')).not.toBeNull();
    expect(text(tableMarkup(list, names, null, 4, NOW, true))).toContain("只显示最近的 1000 个");
  });
});

describe("失败原因", () => {
  it.each([
    ["credential_error", "游戏账号或密码不正确，或游戏账号下没有这个角色"], ["character_bound", "角色已绑定到其他账号"], ["profile_missing", "网站上没有这个角色的挂机配置"],
    ["kicked_elsewhere", "账号在别处登录"], ["busy", "游戏服务器认为角色仍在线"], ["ltsd_taken_over", "用户自己开着 KE"], ["character_in_use", "用户自己开着 KE"],
    ["quota_wait", "账号的实例额度已满"], ["ltsd_unreachable", "暂时无法从网站取得启动许可"], ["launch_rejected", "暂时无法从网站取得启动许可"],
    ["server_closed", "游戏服务器关闭了连接"], ["net_error", "连不上游戏服务器"], ["unknown_disconnect", "连接中断，原因未知"], ["start_timeout", "启动超时"], ["stopped", "程序自行退出"],
    ["trap", "程序崩溃"], ["internal", "程序崩溃"], ["cache_invalid", "服务器上的程序文件或启动数据异常"], ["launch_invalid", "服务器上的程序文件或启动数据异常"],
    ["auth_failed", "网站授权失败"], ["token_expired", "网站授权失败"], ["clock_skew", "网站授权失败"], ["some_code", "未知原因（some_code）"], ["constructor", "未知原因（constructor）"], [null, "暂无原因"],
  ])("%s → %s", (reason, expected) => expect(reasonText(reason)).toBe(expected));
});

describe("详情侧栏", () => {
  it("快照、统计、死亡、用户与权益", () => {
    const html = drawer(instanceView("1"), { siblings: [{ id: "2", char_name: "小号", state: "stopped" }] });
    const content = text(html);
    for (const part of ["在 vps-1 上", "二转 V6-Eden", "prt_fild08 (120, 88)", "8,000 / 9,000", "100 / 420", "30.0%", "1,268,400", "6 时 5 分", "4,321", "987 件", "+55,000", "2 次",
      "gl_knt01，被深渊骑士击杀", "3 小时前", "夜雨听风 #54", "player54@example.com", "已用 2 / 4", "pl****54", "小号", "已停止"]) expect(content).toContain(part);
    expect(dom(html).querySelector<HTMLAnchorElement>('a[href="/account/admin?user=54"]')!.textContent).toBe("查看账号与权益");
  });

  it("没有快照、没有死亡记录、没有权益", () => {
    const instance = instanceView("1", { state: "stopped", agent_id: null, status_at: null });
    const base = detailOf(instance, { deaths: [], entitlement: { eligible: false, hosting_expires_at: null, cap: 0, used: 0 } });
    const content = text(drawerMarkup({ instance, detail: { ...base, instance: { ...base.instance, status: null } }, error: null, account: null, missing: false, busy: false }, names, NOW));
    for (const part of ["还没有状态数据", "没有死亡记录", "未开通", "这个账号没有离线挂机权益，不能启动。"]) expect(content).toContain(part);
  });

  it("需要处理：原因、时间、服务器与处理建议", () => {
    const content = text(drawer(instanceView("1", { state: "error", agent_id: null, reason: "credential_error", reason_at: NOW - 2 * HOUR, reason_agent: "a2" })));
    expect(content).toContain("2 小时前在 vps-2 上，已停止重试");
    expect(content).toContain("用户需要删除这个角色，再用正确的密码重新添加");
  });

  it("删除后只剩说明，没有操作按钮", () => {
    const html = drawerMarkup({ instance: instanceView("1"), detail: null, error: null, account: null, missing: true, busy: false }, names, NOW);
    expect(text(html)).toContain("这个角色已被删除");
    expect([...dom(html).querySelectorAll("[data-act]")].map((item) => item.getAttribute("data-act"))).toEqual(["close"]);
  });

  it.each<[HostedState, string[]]>([
    ["running", ["sync", "move", "stop", "disable"]], ["backoff", ["move", "stop", "disable"]], ["starting", ["move", "stop", "disable"]],
    ["queued", ["stop", "disable"]], ["migrating", ["stop", "disable"]], ["stopping", ["disable"]], ["stopped", ["start", "disable"]], ["error", ["start", "disable"]], ["disabled", ["enable"]],
  ])("操作按钮：%s → %o", (state, expected) => {
    expect(actionsFor(instanceView("1", { state }))).toEqual(expected);
    const buttons = [...dom(drawer(instanceView("1", { state }))).querySelectorAll(".hst-actions [data-act]")];
    expect(buttons.map((button) => button.getAttribute("data-act"))).toEqual(expected);
  });

  it("停用后仍在退出的角色没有操作；到期时启动按钮置灰并说明", () => {
    expect(actionsFor(instanceView("1", { state: "stopping", disabled_reason: "x" }))).toEqual([]);
    const html = drawer(instanceView("1", { state: "stopped" }), { entitlement: { eligible: false, hosting_expires_at: NOW - DAY, cap: 1, used: 0 } });
    expect(dom(html).querySelector<HTMLButtonElement>('[data-act="start"]')!.disabled).toBe(true);
    expect(text(html)).toContain("离线挂机已到期，续费后才能启动。");
  });
});

it("用户填写的内容一律转义", () => {
  const evil = instanceView("1", { state: "disabled", char_name: EVIL, disabled_reason: EVIL, map: EVIL, user: { id: 1, display_name: EVIL, email: EVIL } });
  const detail = detailOf(evil, { deaths: [{ died_at: NOW, map: EVIL, killer_name: EVIL, skill_name: EVIL }], siblings: [{ id: EVIL, char_name: EVIL, state: "running" }] });
  detail.instance.game_account_masked = EVIL;
  detail.instance.status = { map: { name: EVIL }, vitals: { hp: EVIL }, stats: { kills: EVIL } };
  const html = [
    fleetMarkup(overviewOf([evil], [agentView("a1", { name: EVIL, version: EVIL })]), NOW, false), tableMarkup([evil], new Map([["a1", EVIL]]), null, 12, NOW, false),
    drawerMarkup({ instance: evil, detail, error: EVIL, account: EVIL, missing: false, busy: false }, names, NOW), text(tabsMarkup([evil], "all")),
  ].join("");
  expect(dom(html).querySelector("img")).toBeNull();
});

describe("换服务器与清空的估算", () => {
  const agents = [
    agentView("a1", { used: 26, max_instances: 40 }), agentView("a2", { used: 3, max_instances: 10 }), agentView("a3", { used: 28, max_instances: 30 }),
    agentView("full", { used: 5 }), agentView("paused", { health: "paused", accepting: false }), agentView("lost", { health: "lost" }),
  ];

  it("只有在线、接新、有空位的其他服务器可选", () => {
    expect(moveTargets(agents, "a1").map((item) => [item.agent.id, item.blocked])).toEqual([
      ["a2", null], ["a3", null], ["full", "已满"], ["paused", "暂停接新"], ["lost", "不在线"],
    ]);
  });

  it("移动 24 个，空位 9 个，约 15 个排队", () => {
    const list = [
      ...Array.from({ length: 24 }, (_, index) => instanceView(String(index), { state: index === 0 ? "backoff" : "running" })),
      instanceView("x", { state: "stopping" }), instanceView("y", { state: "migrating" }), instanceView("z", { agent_id: "a2" }),
    ];
    expect(drainEstimate(overviewOf(list, agents), "a1")).toEqual({ moving: 24, room: 9, queued: 15 });
    expect(drainEstimate(overviewOf(list.slice(0, 3), agents), "a1")).toEqual({ moving: 3, room: 9, queued: 0 });
  });
});
