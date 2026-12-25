// 托管管理页的展示函数：输入接口数据，输出 HTML。角色与服务器的状态由服务端判定，这里只负责显示。
// 角色名、昵称、邮箱、停用原因、状态快照都是用户可控内容，拼进 HTML 前一律经过 esc()。
import type { AgentView, HostedState, HostingDetail, HostingOverview, InstanceView } from "./admin-hosting-api";

type Tone = "good" | "wait" | "idle" | "bad";
export type RoleAction = "sync" | "move" | "stop" | "disable" | "start" | "enable";

const MIN_MS = 60_000;
/** 状态快照随 5 分钟心跳上报；超过两个周期没有更新就提示数据较旧（与用户面板一致）。 */
const STALE_AFTER_MS = 12 * MIN_MS;
/** 超过 90 年的有效期按“永久”展示。 */
const PERMANENT_MS = 90 * 365 * 24 * 60 * MIN_MS;

const STATES: Record<HostedState, { label: string; tone: Tone }> = {
  running: { label: "运行中", tone: "good" }, starting: { label: "启动中", tone: "wait" }, queued: { label: "排队中", tone: "wait" },
  backoff: { label: "等待重连", tone: "wait" }, stopping: { label: "停止中", tone: "wait" }, migrating: { label: "迁移中", tone: "wait" },
  stopped: { label: "已停止", tone: "idle" }, error: { label: "需要处理", tone: "bad" }, disabled: { label: "已停用", tone: "bad" },
};

export const TABS: readonly { id: string; label: string; states: readonly HostedState[] | null }[] = [
  { id: "all", label: "全部", states: null },
  { id: "error", label: "需要处理", states: ["error"] },
  { id: "running", label: "运行中", states: ["running"] },
  { id: "backoff", label: "等待重连", states: ["backoff"] },
  { id: "busy", label: "排队或切换中", states: ["queued", "starting", "stopping", "migrating"] },
  { id: "stopped", label: "已停止", states: ["stopped"] },
  { id: "disabled", label: "已停用", states: ["disabled"] },
];

const REASONS = new Map<string, string>([
  ["credential_error", "游戏账号或密码不正确，或游戏账号下没有这个角色"],
  ["character_bound", "角色已绑定到其他账号"],
  ["profile_missing", "网站上没有这个角色的挂机配置"],
  ["kicked_elsewhere", "账号在别处登录"],
  ["busy", "游戏服务器认为角色仍在线"],
  ["ltsd_taken_over", "用户自己开着 KE"],
  ["character_in_use", "用户自己开着 KE"],
  ["quota_wait", "账号的实例额度已满"],
  ["ltsd_unreachable", "暂时无法从网站取得启动许可"],
  ["launch_rejected", "暂时无法从网站取得启动许可"],
  ["server_closed", "游戏服务器关闭了连接"],
  ["net_error", "连不上游戏服务器"],
  ["unknown_disconnect", "连接中断，原因未知"],
  ["start_timeout", "启动超时"],
  ["stopped", "程序自行退出"],
  ["trap", "程序崩溃"],
  ["internal", "程序崩溃"],
  ["cache_invalid", "服务器上的程序文件或启动数据异常"],
  ["launch_invalid", "服务器上的程序文件或启动数据异常"],
  ["auth_failed", "网站授权失败"],
  ["token_expired", "网站授权失败"],
  ["clock_skew", "网站授权失败"],
]);

/** “需要处理”时附带的处理建议。 */
const ADVICE = new Map<string, string>([
  ["credential_error", "用户需要删除这个角色，再用正确的密码重新添加。"],
  ["character_bound", "用户需要先完成换绑，再重新启动。"],
  ["profile_missing", "用户需要先在「我的 KE 配置」里保存一份配置。"],
  ["trap", "可以先点启动再试一次；再次崩溃就需要查日志。"],
  ["internal", "可以先点启动再试一次；再次崩溃就需要查日志。"],
]);

const STOP_REASONS = new Map<string, string>([
  ["user", "用户手动停止"],
  ["admin", "管理员停止"],
  ["no-hosting-entitlement", "离线挂机已到期或未开通"],
  ["over-hosting-cap", "超过实例额度，自动停止"],
  ["disabled", "停用时停止，现已解除停用"],
]);

const SERVERS = new Map<number, string>([[5, "二转 V6-Eden"], [3, "三转 V6-Online"], [6, "App服 V6-APP"]]);

const ACTION_LABELS: Record<RoleAction, string> = { sync: "重载配置", move: "换服务器", stop: "停止", disable: "停用", start: "启动", enable: "解除停用" };
const WARN_ACTIONS: ReadonlySet<RoleAction> = new Set(["stop", "disable"]);
const GO_ACTIONS: ReadonlySet<RoleAction> = new Set(["start", "enable"]);

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" };
export const esc = (value: unknown): string => String(value ?? "").replace(/[&<>"']/gu, (char) => ESCAPES[char]!);

const numbers = new Intl.NumberFormat("zh-CN");
const finite = (value: unknown): number => (Number.isFinite(Number(value)) ? Number(value) : 0);
const fmt = (value: unknown): string => numbers.format(finite(value));
const signed = (value: unknown): string => `${finite(value) > 0 ? "+" : ""}${fmt(value)}`;
const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

export const reasonText = (reason: string | null): string => (reason === null ? "暂无原因" : REASONS.get(reason) ?? `未知原因（${reason}）`);

function duration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / MIN_MS));
  if (minutes < 60) return `${minutes} 分钟`;
  return minutes < 24 * 60 ? `${Math.floor(minutes / 60)} 小时` : `${Math.floor(minutes / 60 / 24)} 天`;
}

export function ago(timestamp: number, now: number): string {
  const ms = Math.max(0, now - timestamp);
  return ms < MIN_MS ? `${Math.floor(ms / 1000)} 秒前` : `${duration(ms)}前`;
}

function retryText(timestamp: number | null, now: number): string {
  if (timestamp === null) return "";
  return timestamp - now < MIN_MS ? "马上重试" : `${duration(timestamp - now)}后重试`;
}

function elapsed(ms: unknown): string {
  const minutes = Math.floor(finite(ms) / MIN_MS);
  return minutes < 60 ? `${minutes} 分` : `${Math.floor(minutes / 60)} 时 ${minutes % 60} 分`;
}

const date = (timestamp: number): string => new Date(timestamp).toLocaleDateString("zh-CN");
const freeSlots = (agent: AgentView): number => Math.max(0, agent.max_instances - agent.used);
const isReporting = (agent: AgentView): boolean => agent.health === "online" || agent.health === "paused";
/** 与服务端 markMigrating 的条件一致：已分配、要求运行、且没有在迁移。 */
const isMovable = (instance: InstanceView): boolean => ["running", "backoff", "starting"].includes(instance.state);
const stamp = (state: HostedState): string => `<span class="hst-stamp is-${STATES[state].tone}">${STATES[state].label}</span>`;

/* ---- 服务器区 ---- */

function healthText(agent: AgentView, now: number): { label: string; note: string } {
  const silent = agent.last_seen === null ? "" : duration(now - agent.last_seen);
  switch (agent.health) {
    case "online": return { label: "在线", note: "" };
    case "paused": return { label: "在线，暂停接新", note: "" };
    case "never": return { label: "还没有上报", note: "" };
    case "down": return { label: "已判定故障", note: "恢复上报后会自动重新上线" };
    case "lost": return { label: `失联 ${silent}`, note: "失联超过 33 分钟后，角色会自动转到其他服务器" };
    case "lost_frozen": return {
      label: `失联 ${silent}，自动转移已暂停`,
      note: agent.frozen_reason === "majority_expired" ? "半数以上服务器同时失联，角色不会自动转移" : "网站近期没有收到任何心跳，角色不会自动转移",
    };
  }
}

function loadMarkup(agent: AgentView): string {
  const { load, cpu_cores: cores } = agent;
  if (!isReporting(agent) || load === null || cores === null) return `<div class="hst-load"><div>平均负载</div><div class="hst-sub">暂无</div></div>`;
  const high = load[1] >= cores;
  const percent = Math.min(100, Math.round((load[1] / cores) * 100));
  return `<div class="hst-load"><div>平均负载，${cores} 核</div>
    <div class="hst-gauge"><i class="${high ? "is-high" : ""}" style="width:${percent}%"></i></div>
    <dl class="hst-load-nums">${["1 分钟", "5 分钟", "15 分钟"].map((label, index) => `<div><dt>${label}</dt><dd>${load[index]!.toFixed(2)}</dd></div>`).join("")}</dl>
    ${high ? '<div class="hst-load-high">负载已达到核数，建议暂停接新或换走几个角色</div>' : ""}</div>`;
}

const slotClass = (state: HostedState): string => (state === "running" || state === "backoff" || state === "starting" ? state : "moving");

export function fleetMarkup(data: HostingOverview, now: number, busy: boolean): string {
  if (data.agents.length === 0) return '<p class="hst-empty">还没有登记服务器。</p>';
  const off = busy ? "disabled" : "";
  return data.agents.map((agent) => {
    const list = data.instances.filter((instance) => instance.agent_id === agent.id);
    const { label, note } = healthText(agent, now);
    const id = esc(agent.id);
    const movable = isReporting(agent) && list.some(isMovable);
    const why = isReporting(agent) ? "没有可以移动的角色" : "服务器没有上报，等不到退出确认，不能清空";
    return `<article class="hst-vps">
      <div>
        <button type="button" class="hst-vps-name" data-act="only" data-id="${id}" title="只看这台上的角色">${esc(agent.name)}</button>
        <div class="hst-vps-state"><i class="hst-dot is-${agent.health}"></i>${label}</div>
        <div class="hst-sub">${note ? `${note}<br>` : ""}${agent.last_seen === null ? "" : `${ago(agent.last_seen, now)}上报<br>`}${agent.version === null ? "" : `版本 ${esc(agent.version)}`}</div>
      </div>
      <div>
        <div class="hst-slots">${list.map((instance) => {
          const title = `${esc(instance.char_name)}：${STATES[instance.state].label}`;
          return `<button type="button" class="hst-slot is-${slotClass(instance.state)}" data-act="open" data-id="${esc(instance.id)}" title="${title}" aria-label="${title}"></button>`;
        }).join("")}${'<i class="hst-slot is-free"></i>'.repeat(freeSlots(agent))}</div>
        <div class="hst-slot-caption">已用 <b>${agent.used}</b> / ${agent.max_instances}，剩 ${freeSlots(agent)} 个空位</div>
        <div class="hst-row">
          <button type="button" class="hst-btn ${agent.accepting ? "" : "is-go"}" data-act="toggle" data-id="${id}" ${off}>${agent.accepting ? "暂停接新" : "恢复接新"}</button>
          <button type="button" class="hst-btn" data-act="cap" data-id="${id}" ${off}>改上限</button>
          <button type="button" class="hst-btn is-warn" data-act="drain" data-id="${id}" ${movable ? off : `disabled title="${why}"`}>清空这台</button>
        </div>
      </div>
      ${loadMarkup(agent)}
    </article>`;
  }).join("");
}

/* ---- 角色列表 ---- */

export interface RoleFilter {
  tab: string;
  agent: string;
  query: string;
}

const inTab = (instance: InstanceView, tab: string): boolean => TABS.find((item) => item.id === tab)?.states?.includes(instance.state) ?? true;

export function filterInstances(instances: readonly InstanceView[], filter: RoleFilter): InstanceView[] {
  const query = filter.query.trim().toLowerCase();
  // “#7”只匹配编号正好是 7 的用户，不带 # 时按包含匹配。
  const exactId = /^#\d+$/u.test(query) ? Number(query.slice(1)) : null;
  return instances.filter((instance) => {
    if (!inTab(instance, filter.tab) || (filter.agent !== "" && instance.agent_id !== filter.agent)) return false;
    if (exactId !== null) return instance.user.id === exactId;
    return `${instance.char_name}\n${instance.user.display_name}\n${instance.user.email}\n${instance.user.id}`.toLowerCase().includes(query);
  });
}

export function tabsMarkup(instances: readonly InstanceView[], active: string): string {
  return TABS.map(({ id, label }) => {
    const count = instances.filter((instance) => inTab(instance, id)).length;
    return `<button type="button" class="hst-tab ${id === "error" && count > 0 ? "is-bad" : ""}" data-act="tab" data-id="${id}" aria-pressed="${active === id}">${label}<b>${count}</b></button>`;
  }).join("");
}

function whyText(instance: InstanceView, now: number): string {
  if (instance.state === "backoff") return [reasonText(instance.reason), retryText(instance.retry_at, now)].filter(Boolean).join("，");
  if (instance.state === "error") return reasonText(instance.reason);
  if (instance.state === "disabled") return `停用原因：${instance.disabled_reason ?? ""}`;
  return instance.state === "stopped" ? STOP_REASONS.get(instance.stop_reason ?? "") ?? "" : "";
}

const levelText = (instance: InstanceView): string => (instance.base_level === null ? "" : `Lv.${instance.base_level} / ${instance.job_level ?? "?"}`);

export function tableMarkup(list: readonly InstanceView[], agentNames: ReadonlyMap<string, string>, openId: string | null, limit: number, now: number, truncated: boolean): string {
  const notice = truncated ? '<p class="hst-truncated">角色太多，只显示最近的 1000 个，没有停止的会优先保留。</p>' : "";
  if (list.length === 0) return `${notice}<div class="hst-empty">没有符合条件的角色。<button type="button" class="hst-link" data-act="clear">清除筛选</button></div>`;
  const rows = list.slice(0, limit).map((instance) => {
    const why = whyText(instance, now);
    const stale = instance.state === "running" && instance.status_at !== null && now - instance.status_at > STALE_AFTER_MS;
    const agent = instance.agent_id === null ? "未分配" : agentNames.get(instance.agent_id) ?? instance.agent_id;
    return `<tr data-act="open" data-id="${esc(instance.id)}" class="${openId === instance.id ? "is-open" : ""}">
      <td><button type="button" class="hst-role-name" data-act="open" data-id="${esc(instance.id)}">${esc(instance.char_name)}</button><div class="hst-sub">${levelText(instance)}</div></td>
      <td>${stamp(instance.state)}${why ? `<div class="hst-why">${esc(why)}</div>` : ""}</td>
      <td data-label="服务器">${esc(agent)}</td>
      <td data-label="用户">${esc(instance.user.display_name)} <span class="hst-sub">#${instance.user.id}</span></td>
      <td data-label="地图">${instance.map === null ? "暂无" : esc(instance.map)}</td>
      <td data-label="最近状态">${instance.status_at === null ? "暂无" : ago(instance.status_at, now)}${stale ? ' <span class="hst-stale">数据较旧</span>' : ""}</td>
    </tr>`;
  }).join("");
  const more = list.length > limit ? `<button type="button" class="hst-more" data-act="more">再显示 ${Math.min(20, list.length - limit)} 个（共 ${list.length} 个）</button>` : "";
  return `${notice}<table class="hst-table"><thead><tr><th>角色</th><th>状态</th><th>服务器</th><th>用户</th><th>地图</th><th>最近状态</th></tr></thead><tbody>${rows}</tbody></table>${more}`;
}

/* ---- 详情侧栏 ---- */

export function actionsFor(instance: Pick<InstanceView, "state" | "disabled_reason">): RoleAction[] {
  switch (instance.state) {
    case "running": return ["sync", "move", "stop", "disable"];
    case "backoff": case "starting": return ["move", "stop", "disable"];
    case "queued": case "migrating": return ["stop", "disable"];
    case "stopping": return instance.disabled_reason === null ? ["disable"] : [];
    case "stopped": case "error": return ["start", "disable"];
    case "disabled": return ["enable"];
  }
}

function noteText(instance: InstanceView, agentNames: ReadonlyMap<string, string>, now: number): { title: string; body: string; bad: boolean } | null {
  const why = whyText(instance, now);
  switch (instance.state) {
    case "error": {
      const when = instance.reason_at === null ? "" : `${ago(instance.reason_at, now)}`;
      const where = instance.reason_agent === null ? "" : `在 ${agentNames.get(instance.reason_agent) ?? instance.reason_agent} 上`;
      return { title: why, body: `${when}${where}${when || where ? "，" : ""}已停止重试。${ADVICE.get(instance.reason ?? "") ?? ""}`, bad: true };
    }
    case "backoff": return { title: reasonText(instance.reason), body: `${retryText(instance.retry_at, now) || "稍后自动重试"}。`, bad: false };
    case "disabled": return { title: why, body: "用户能看到这条原因。", bad: true };
    case "stopping": return { title: "正在下线", body: `等服务器确认进程退出，通常约 1 分钟。${instance.disabled_reason === null ? "" : `停用原因：${instance.disabled_reason}`}`, bad: instance.disabled_reason !== null };
    case "migrating": return { title: "正在换服务器", body: "原服务器确认退出后，会在新服务器重新登录。", bad: false };
    case "queued": return { title: "正在排队", body: "有空位后会自动启动。", bad: false };
    default: return why ? { title: why, body: "", bad: false } : null;
  }
}

export interface DrawerModel {
  /** null 表示还没读到（例如不在列表里的角色）。 */
  instance: InstanceView | null;
  /** 服务端确认这个角色已经不存在。 */
  missing: boolean;
  detail: HostingDetail | null;
  error: string | null;
  /** 点过“显示”之后的完整游戏账号。 */
  account: string | null;
  busy: boolean;
}

const rows = (items: readonly (readonly [string, string])[]): string => `<dl>${items.map(([label, value]) => `<dt>${label}</dt><dd>${value}</dd>`).join("")}</dl>`;

function snapshotMarkup(status: unknown): string {
  if (status === null) return '<section><h3>角色状态</h3><p class="hst-sub">还没有状态数据。</p></section>';
  const { vitals: rawVitals, map: rawMap, stats: rawStats } = record(status);
  const vitals = record(rawVitals), map = record(rawMap), stats = record(rawStats);
  const place = typeof map.name === "string" && map.name !== "" ? `${esc(map.name)}${map.x == null || map.y == null ? "" : ` (${fmt(map.x)}, ${fmt(map.y)})`}` : "暂无";
  const weight = finite(vitals.weight_max) > 0 ? `${((finite(vitals.weight) / finite(vitals.weight_max)) * 100).toFixed(1)}%` : "暂无";
  const run = rawStats == null ? "" : `<section><h3>本次挂机，已 ${elapsed(stats.elapsed_ms)}</h3>${rows([
    ["击杀", fmt(stats.kills)], ["获得道具", `${fmt(stats.item_count)} 件`], ["Zeny 变化", signed(stats.zeny_net)], ["死亡", `${fmt(stats.deaths)} 次`],
  ])}</section>`;
  return `<section><h3>角色状态</h3>${rows([
    ["位置", place], ["HP", `${fmt(vitals.hp)} / ${fmt(vitals.hp_max)}`], ["SP", `${fmt(vitals.sp)} / ${fmt(vitals.sp_max)}`], ["负重", weight], ["Zeny", fmt(vitals.zeny)],
  ])}</section>${run}`;
}

function entitlementText({ eligible, hosting_expires_at: expires }: HostingDetail["entitlement"], now: number): string {
  if (expires === null) return "未开通";
  if (expires - now > PERMANENT_MS) return "永久";
  return eligible || expires > now ? `${date(expires)} 到期` : `已于 ${date(expires)} 到期`;
}

function detailMarkup(detail: HostingDetail, account: string | null, busy: boolean, now: number): string {
  const { instance, deaths, entitlement, siblings } = detail;
  const { user } = instance;
  const deathRows = deaths.map((death) => `<li><span>${esc(death.map)}，被${esc(death.killer_name)}击杀${death.skill_name ? `（${esc(death.skill_name)}）` : ""}</span><span class="hst-sub">${ago(death.died_at, now)}</span></li>`).join("");
  const shown = account === null
    ? `${esc(instance.game_account_masked)} <button type="button" class="hst-link" data-act="reveal" ${busy ? "disabled" : ""}>显示</button>`
    : esc(account);
  return `${snapshotMarkup(instance.status)}
    <section><h3>最近死亡</h3><ul class="hst-plain">${deathRows || '<li class="hst-sub">没有死亡记录。</li>'}</ul></section>
    <section><h3>用户</h3>${rows([
      ["账号", `${esc(user.display_name)} #${user.id}<br><a class="hst-link" href="/account/admin?user=${user.id}">查看账号与权益</a>`], ["邮箱", esc(user.email)],
      ["离线挂机", entitlementText(entitlement, now)], ["实例额度", `已用 ${entitlement.used} / ${entitlement.cap}`], ["游戏账号", shown],
    ])}</section>
    ${siblings.length === 0 ? "" : `<section><h3>这个用户的其他角色</h3><ul class="hst-plain">${siblings.map((item) => `<li><button type="button" class="hst-link" data-act="open" data-id="${esc(item.id)}">${esc(item.char_name)}</button>${stamp(item.state)}</li>`).join("")}</ul></section>`}`;
}

export function drawerMarkup({ instance, missing, detail, error, account, busy }: DrawerModel, agentNames: ReadonlyMap<string, string>, now: number): string {
  const head = (title: string, sub: string) => `<div class="hst-drawer-head"><div><h2>${title}</h2><div class="hst-sub">${sub}</div></div><button type="button" class="hst-btn" data-act="close">关闭</button></div>`;
  const failure = error === null ? "" : `<p class="hst-error" role="alert">${esc(error)}</p>`;
  const pending = failure || '<p class="hst-sub">正在读取详情…</p>';
  if (missing) return `${head("角色详情", "")}<div class="hst-note is-bad"><b>这个角色已被删除</b>用户已经把它从托管列表里移除。</div>`;
  if (instance === null) return `${head("角色详情", "")}${pending}`;
  const actions = actionsFor(instance);
  const blocked = actions.includes("start") && detail !== null && !detail.entitlement.eligible;
  const buttons = actions.map((action) => {
    const disabled = busy || (action === "start" && (detail === null || blocked));
    const tone = WARN_ACTIONS.has(action) ? "is-warn" : GO_ACTIONS.has(action) ? "is-go" : "";
    return `<button type="button" class="hst-btn ${tone}" data-act="${action}" ${disabled ? "disabled" : ""}>${ACTION_LABELS[action]}</button>`;
  }).join("");
  const note = noteText(instance, agentNames, now);
  const where = instance.agent_id === null ? "未分配服务器" : `在 ${esc(agentNames.get(instance.agent_id) ?? instance.agent_id)} 上`;
  const blockedText = detail?.entitlement.hosting_expires_at === null ? "这个账号没有离线挂机权益，不能启动。" : "离线挂机已到期，续费后才能启动。";
  return `${head(esc(instance.char_name), [levelText(instance), SERVERS.get(instance.nid) ?? `服务器 ${instance.nid}`].filter(Boolean).join("，"))}
    <section>${stamp(instance.state)} <span class="hst-sub">${where}</span>
      ${note === null ? "" : `<div class="hst-note ${note.bad ? "is-bad" : ""}"><b>${esc(note.title)}</b>${esc(note.body)}</div>`}
      ${buttons ? `<div class="hst-row hst-actions">${buttons}</div>` : ""}
      ${blocked ? `<p class="hst-sub">${blockedText}</p>` : ""}
    </section>
    ${detail === null ? pending : `${failure}${detailMarkup(detail, account, busy, now)}`}`;
}

/* ---- 换服务器与清空的估算（实际以服务端执行时为准） ---- */

/** 除当前这台以外的服务器；blocked 为不能选的原因。 */
export function moveTargets(agents: readonly AgentView[], currentId: string | null): { agent: AgentView; free: number; blocked: string | null }[] {
  return agents.filter((agent) => agent.id !== currentId).map((agent) => ({
    agent, free: freeSlots(agent),
    blocked: agent.health === "paused" ? "暂停接新" : agent.health !== "online" ? "不在线" : freeSlots(agent) === 0 ? "已满" : null,
  }));
}

export function drainEstimate(data: HostingOverview, agentId: string): { moving: number; room: number; queued: number } {
  const moving = data.instances.filter((instance) => instance.agent_id === agentId && isMovable(instance)).length;
  const room = moveTargets(data.agents, agentId).reduce((sum, target) => sum + (target.blocked === null ? target.free : 0), 0);
  return { moving, room, queued: Math.max(0, moving - room) };
}
