// 托管管理页（/account/admin/hosting）：查看并管理运行离线挂机的服务器与托管角色。
// 页面本身不做任何信任——所有接口都由服务端再次校验管理员身份；能不能操作以服务端判定为准。
import "./admin-hosting.css";
import { createHostingAdminApi, type AgentView, type HostingAdminApi, type HostingDetail, type HostingOverview, type InstanceView } from "./admin-hosting-api";
import { drainEstimate, drawerMarkup, esc, filterInstances, fleetMarkup, moveTargets, tableMarkup, tabsMarkup, type RoleFilter } from "./admin-hosting-view";
import { authApi } from "./auth/api";
import { authStore, type AuthStore } from "./auth/store";
import { mountSiteNav, siteNavMarkup } from "./nav";
import { RequestError, userErrorMessage } from "./request-error";

const ADMIN_LEVEL = 100;
const POLL_MS = 30_000;
const FIRST_ROWS = 12;
const MORE_ROWS = 20;
const MAX_INSTANCES = 100;
const SOON = "约 1 分钟内生效。";

export interface AdminHostingDeps {
  store?: Pick<AuthStore, "getState" | "subscribe">;
  api?: HostingAdminApi;
}

/** 重画后用来找回同一个按钮：data-act 加 data-id。 */
interface FocusKey {
  host: HTMLElement;
  act: string;
  id: string | undefined;
}

export function mountAdminHostingPage(root: HTMLElement, deps: AdminHostingDeps = {}): () => void {
  const store = deps.store ?? authStore;
  const api = deps.api ?? createHostingAdminApi(authApi);
  document.title = "托管管理 · 露天商店.Ro";
  root.innerHTML = `
  <header class="site-header">
    <div class="topbar page-width">
      <a class="brand" href="/"><span class="brand-mark brand-mark--logo"><img src="/brand/LTSD_128.png" alt="" width="46" height="46" /></span><span><strong>露天商店.Ro</strong><small>玩家交易资料站</small></span></a>
      ${siteNavMarkup(null)}
    </div>
  </header>
  <main class="page-width hst-page">
    <header class="hst-head">
      <div><div class="hst-sub"><a class="hst-link" href="/account/admin">管理员后台</a> / 托管管理</div><h1>托管管理</h1></div>
      <div id="hst-refresh" class="hst-refresh"><span id="hst-fresh" role="status"></span><button type="button" class="hst-btn" data-act="refresh">立即刷新</button></div>
    </header>
    <section id="hst-gate" class="hst-gate"></section>
    <div id="hst-main">
      <section class="hst-fleet" aria-labelledby="hst-fleet-title">
        <div class="hst-fleet-head">
          <h2 id="hst-fleet-title">服务器</h2>
          <div class="hst-legend" aria-label="图例">
            <span><i class="hst-slot is-running"></i>运行中</span><span><i class="hst-slot is-starting"></i>启动中</span><span><i class="hst-slot is-backoff"></i>等待重连</span>
            <span><i class="hst-slot is-moving"></i>停止或迁移中</span><span><i class="hst-slot is-free"></i>空位</span>
          </div>
        </div>
        <div id="hst-fleet"></div>
      </section>
      <section class="hst-roles" aria-labelledby="hst-roles-title">
        <h2 id="hst-roles-title">托管角色</h2>
        <div id="hst-tabs" class="hst-tabs"></div>
        <div id="hst-filters" class="hst-filters">
          <input id="hst-search" type="search" autocomplete="off" placeholder="搜索角色名、用户昵称、邮箱或用户编号" aria-label="搜索">
          <select id="hst-agent" aria-label="服务器"></select>
        </div>
        <div id="hst-table" class="hst-sheet"></div>
      </section>
    </div>
    <aside id="hst-drawer" class="hst-drawer" aria-label="角色详情" hidden></aside>
    <dialog id="hst-dialog" class="hst-dialog"></dialog>
    <div id="hst-toast" class="hst-toast" role="status" hidden></div>
  </main>`;
  mountSiteNav(root);

  const q = <T extends HTMLElement = HTMLElement>(selector: string): T => root.querySelector<T>(selector)!;
  const gate = q("#hst-gate"), main = q("#hst-main"), refreshBox = q("#hst-refresh"), fresh = q("#hst-fresh"), fleet = q("#hst-fleet"), tabs = q("#hst-tabs"), table = q("#hst-table");
  const search = q<HTMLInputElement>("#hst-search"), agentSelect = q<HTMLSelectElement>("#hst-agent"), drawer = q("#hst-drawer"), dialog = q<HTMLDialogElement>("#hst-dialog"), toast = q("#hst-toast");

  const filter: RoleFilter = { tab: "all", agent: "", query: "" };
  let limit = FIRST_ROWS;
  let data: HostingOverview | null = null;
  let loadedAt = 0;
  let failed = false;
  let openId: string | null = null;
  let detail: HostingDetail | null = null;
  let detailError: string | null = null;
  let missing = false;
  let account: string | null = null;
  let busy = false;
  let enabled = false;
  let expired = false;
  let loadedFor: string | null = null;
  let loadSeq = 0;
  let detailSeq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let submitDialog: ((form: HTMLFormElement) => void) | null = null;
  let drawerOpener: FocusKey | null = null;
  let dialogOpener: FocusKey | null = null;
  let wantedFocus: FocusKey | null = null;

  /** 以服务端时间为准显示“几分钟前”，不受管理员电脑时钟影响。 */
  const now = (): number => (data === null ? Date.now() : data.server_time_ms + (Date.now() - loadedAt));
  const agentNames = (): Map<string, string> => new Map(data?.agents.map((agent) => [agent.id, agent.name]));
  const agentOf = (id: string | null): AgentView | undefined => data?.agents.find((agent) => agent.id === id);
  const currentInstance = (): InstanceView | null => data?.instances.find((item) => item.id === openId) ?? detail?.instance ?? null;

  /* ---- 重画：内容没变就不动 DOM；变了则保住键盘焦点 ---- */

  const painted = new Map<HTMLElement, string>();

  function focusKey(element: Element | null): FocusKey | null {
    const target = element?.closest<HTMLElement>("[data-act]");
    const host = [fleet, tabs, table, drawer].find((item) => item.contains(target ?? null));
    return target && host ? { host, act: target.dataset.act!, id: target.dataset.id } : null;
  }

  function restoreFocus(key: FocusKey | null): void {
    if (key === null) return;
    const target = [...key.host.querySelectorAll<HTMLButtonElement>("button[data-act]")].find((item) => item.dataset.act === key.act && item.dataset.id === key.id)
      ?? key.host.querySelector<HTMLButtonElement>('[data-act="close"]');
    // 请求期间按钮是禁用的，不能聚焦：记下来，等它恢复可用后再聚焦。
    wantedFocus = target?.disabled ? key : null;
    // 默认的 focus() 会把页面滚回这个按钮，自动刷新时会打断正在往下看的人。
    target?.focus({ preventScroll: true });
  }

  function paint(host: HTMLElement, html: string): void {
    if (painted.get(host) === html) return;
    const focused = document.activeElement;
    const key = host.contains(focused) ? focusKey(focused) : focused === document.body && wantedFocus?.host === host ? wantedFocus : null;
    host.innerHTML = html;
    painted.set(host, html);
    restoreFocus(key);
  }

  function drawRoles(): void {
    if (data === null) return;
    paint(tabs, tabsMarkup(data.instances, filter.tab));
    paint(table, tableMarkup(filterInstances(data.instances, filter), agentNames(), openId, limit, now(), data.truncated));
  }

  function drawDrawer(): void {
    drawer.hidden = openId === null;
    paint(drawer, openId === null ? "" : drawerMarkup({ instance: currentInstance(), missing, detail, error: detailError, account, busy }, agentNames(), now()));
  }

  function draw(): void {
    if (data === null) {
      fresh.textContent = failed ? "读取失败，30 秒后自动重试" : "正在读取…";
      paint(fleet, failed ? '<p class="hst-empty">暂时读不到托管数据，请检查网络后点“立即刷新”。</p>' : '<p class="hst-empty">正在读取…</p>');
      paint(tabs, "");
      paint(table, "");
      paint(agentSelect, '<option value="">全部服务器</option>');
    } else {
      const age = Math.floor((Date.now() - loadedAt) / 60_000);
      fresh.textContent = failed ? `更新失败，显示的是 ${age < 1 ? "不到 1" : age} 分钟前的数据` : "每 30 秒自动刷新，刚刚更新";
      paint(fleet, fleetMarkup(data, now(), busy));
      paint(agentSelect, `<option value="">全部服务器</option>${data.agents.map((agent) => `<option value="${esc(agent.id)}">${esc(agent.name)}</option>`).join("")}`);
      if (agentOf(filter.agent) === undefined) filter.agent = "";
      agentSelect.value = filter.agent;
      drawRoles();
    }
    fresh.classList.toggle("is-error", failed);
    drawDrawer();
  }

  function say(text: string, isError = false): void {
    clearTimeout(toastTimer);
    toast.textContent = text;
    toast.classList.toggle("is-error", isError);
    toast.hidden = false;
    toastTimer = setTimeout(() => { toast.hidden = true; }, isError ? 8000 : 4200);
  }

  /* ---- 读取 ---- */

  /** 登录失效：停止轮询并显示登录入口。 */
  function handleExpired(error: unknown): boolean {
    if (!(error instanceof RequestError) || error.status !== 401) return false;
    expired = true;
    syncAuth();
    return true;
  }

  function schedule(): void {
    clearTimeout(timer);
    if (enabled && document.visibilityState !== "hidden") timer = setTimeout(() => void refresh(), POLL_MS);
  }

  async function loadOverview(): Promise<void> {
    const seq = ++loadSeq;
    clearTimeout(timer);
    try {
      const next = await api.overview();
      if (seq !== loadSeq) return;
      data = next;
      loadedAt = Date.now();
      failed = false;
    } catch (error) {
      if (seq !== loadSeq || handleExpired(error)) return;
      failed = true;
    }
    draw();
    schedule();
  }

  async function loadDetail(): Promise<void> {
    const seq = ++detailSeq;
    if (openId === null) return;
    try {
      const next = await api.detail(openId);
      if (seq !== detailSeq) return;
      detail = next;
      detailError = null;
    } catch (error) {
      if (seq !== detailSeq || handleExpired(error)) return;
      if (error instanceof RequestError && error.status === 404) missing = true;
      else detailError = userErrorMessage(error, "详情读取失败，请稍后重试。");
    }
    drawDrawer();
  }

  async function refresh(): Promise<void> {
    await Promise.all([loadOverview(), loadDetail()]);
  }

  /* ---- 侧栏 ---- */

  function showRole(id: string | null): void {
    openId = id;
    detail = null;
    detailError = null;
    missing = false;
    account = null;
    void loadDetail();
    draw();
  }

  function openRole(id: string, trigger: HTMLElement): void {
    const key = focusKey(trigger);
    if (key !== null && key.host !== drawer) drawerOpener = key;
    showRole(id);
    drawer.scrollTop = 0;
    drawer.querySelector<HTMLElement>('[data-act="close"]')?.focus();
  }

  function closeRole(): void {
    showRole(null);
    restoreFocus(drawerOpener);
    drawerOpener = null;
  }

  /* ---- 操作 ---- */

  function setBusy(next: boolean): void {
    busy = next;
    for (const button of dialog.querySelectorAll("button")) button.disabled = next;
    draw();
  }

  function dialogError(text: string): void {
    const line = dialog.querySelector<HTMLElement>("[role=alert]");
    if (line === null) return;
    line.textContent = text;
    line.hidden = text === "";
  }

  /** 执行一次写操作：期间按钮禁用、只发一次；结束后无论成败都立即刷新。work 返回成功提示。 */
  async function run(work: () => Promise<string>): Promise<void> {
    if (busy) return;
    dialogError("");
    setBusy(true);
    let message = "", problem: unknown = null;
    try {
      message = await work();
    } catch (error) {
      problem = error;
    }
    setBusy(false);
    if (problem === null) {
      dialog.close();
      say(message);
    } else {
      if (handleExpired(problem)) return;
      const text = userErrorMessage(problem, "无法确认操作是否完成，请核对最新状态后再试。");
      if (dialog.open) dialogError(text);
      else say(text, true);
    }
    if (enabled) void refresh();
  }

  function ask(trigger: HTMLElement, content: string, confirm: { label: string; tone: string } | null, submit: (form: HTMLFormElement) => void): void {
    dialogOpener = focusKey(trigger);
    submitDialog = submit;
    dialog.innerHTML = `<form class="hst-dlg" method="dialog" novalidate>${content}<p class="hst-error" role="alert" hidden></p>
      <div class="hst-dlg-foot"><button type="button" class="hst-btn" data-act="cancel">${confirm === null ? "关闭" : "取消"}</button>${confirm === null ? "" : `<button type="submit" class="hst-btn ${confirm.tone}">${esc(confirm.label)}</button>`}</div></form>`;
    dialog.setAttribute("aria-label", dialog.querySelector("h2")!.textContent!);
    dialog.showModal();
  }

  const field = (form: HTMLFormElement, name: string): string => (form.elements.namedItem(name) as HTMLInputElement).value;

  const roleActions: Record<string, (instance: InstanceView, trigger: HTMLElement) => void> = {
    start: ({ id }) => void run(async () => { await api.act(id, "start"); return `正在启动，${SOON}`; }),
    sync: ({ id }) => void run(async () => { await api.act(id, "sync-config"); return `已通知重载配置，${SOON}`; }),
    enable: ({ id }) => void run(async () => { await api.act(id, "enable"); return "已解除停用，用户或管理员可以重新启动。"; }),
    reveal: ({ id }) => void run(async () => {
      const shown = await api.reveal(id);
      if (openId === id) account = shown;
      return "已显示游戏账号，这次查看会记入审计日志。";
    }),
    stop: ({ id, char_name: name }, trigger) => ask(trigger, `<h2>停止「${esc(name)}」？</h2><p>角色会下线。用户之后可以自己重新启动。</p>`, { label: "停止", tone: "is-warn" },
      () => void run(async () => { await api.act(id, "stop"); return `正在停止，${SOON}`; })),
    disable: ({ id, char_name: name }, trigger) => ask(trigger, `<h2>停用「${esc(name)}」？</h2>
      <p>角色会下线，用户不能启动，也不能删除后重新添加，直到你解除停用。只影响这一个角色，不影响该用户的其他角色。</p>
      <label class="hst-field">停用原因（用户能看到）<textarea name="reason" rows="3" maxlength="200" required></textarea></label>`, { label: "停用", tone: "is-warn" }, (form) => {
      const reason = field(form, "reason").replace(/\s+/gu, " ").trim();
      if (reason === "") dialogError("请填写停用原因。");
      else void run(async () => { await api.disable(id, reason); return `已停用，${SOON}`; });
    }),
    move: ({ id, char_name: name, agent_id: from }, trigger) => {
      const targets = moveTargets(data?.agents ?? [], from);
      const usable = targets.some((target) => target.blocked === null);
      const options = targets.map(({ agent, free, blocked }) => `<option value="${esc(agent.id)}" ${blocked === null ? "" : "disabled"}>${esc(agent.name)}，${blocked ?? `剩 ${free} 个空位`}</option>`).join("");
      ask(trigger, `<h2>把「${esc(name)}」换到哪台？</h2>${usable ? `<label class="hst-field">目标服务器<select name="agent">${options}</select></label>
        <p class="hst-sub">会先在 ${esc(agentOf(from)?.name ?? "原服务器")} 下线，确认退出后再到新服务器登录。登录 IP 会改变，本次挂机统计会重新计算。</p>`
        : "<p>现在没有可以换过去的服务器：其他服务器都已满、暂停接新或不在线。可以先恢复接新或调高上限。</p>"}`,
      usable ? { label: "换服务器", tone: "is-main" } : null, (form) => {
        const target = field(form, "agent");
        void run(async () => { await api.move(id, target); return "正在换服务器，约 1～2 分钟完成。"; });
      });
      // 浏览器会自动选中第一个可用项；没有实现这一点的环境里也要保证提交的是可用服务器。
      const select = dialog.querySelector("select");
      if (select !== null) select.value = targets.find((target) => target.blocked === null)!.agent.id;
    },
  };

  const agentActions: Record<string, (agent: AgentView, trigger: HTMLElement) => void> = {
    toggle: ({ id, name, accepting }) => void run(async () => {
      await api.updateAgent(id, { accepting: !accepting });
      return accepting ? `${name} 已暂停接新，正在挂机的角色不受影响。` : `${name} 已恢复接新。`;
    }),
    cap: ({ id, name, used, max_instances: max }, trigger) => ask(trigger, `<h2>修改 ${esc(name)} 的上限</h2>
      <label class="hst-field">最多同时挂机的角色数<input name="max" type="number" min="1" max="${MAX_INSTANCES}" step="1" value="${max}" required></label>
      <p class="hst-sub">现在有 ${used} 个角色在这台上。改得比 ${used} 小也不会踢掉它们，只是不再接新的。</p>`, { label: "保存上限", tone: "is-main" }, (form) => {
      const value = Number(field(form, "max"));
      if (!Number.isInteger(value) || value < 1 || value > MAX_INSTANCES) dialogError(`上限需要是 1～${MAX_INSTANCES} 的整数。`);
      else void run(async () => { await api.updateAgent(id, { max_instances: value }); return `${name} 的上限已改为 ${value}。`; });
    }),
    drain: ({ id, name }, trigger) => {
      const { moving, room, queued } = drainEstimate(data!, id);
      ask(trigger, `<h2>清空 ${esc(name)}？</h2><p>这台会暂停接新，并移动 ${moving} 个角色到其他服务器。每个角色都会重新登录一次，登录 IP 会改变。</p>
        <div class="hst-note ${queued > 0 ? "is-bad" : ""}"><b>${queued > 0 ? `空位不够，约 ${queued} 个角色要排队` : "空位足够"}</b>其他服务器共有空位 ${room} 个。${queued > 0 ? "可以先恢复别的服务器接新，或调高上限。" : ""}</div>`,
      { label: `清空 ${name}`, tone: "is-warn" },
      () => void run(async () => `正在清空 ${name}，${await api.drain(id)} 个角色会陆续换到其他服务器。`));
    },
  };

  const pageActions: Record<string, (id: string, trigger: HTMLElement) => void> = {
    refresh: () => void refresh(),
    tab: (id) => { filter.tab = id; limit = FIRST_ROWS; drawRoles(); },
    more: () => { limit += MORE_ROWS; drawRoles(); },
    clear: () => { Object.assign(filter, { tab: "all", agent: "", query: "" }); search.value = ""; agentSelect.value = ""; limit = FIRST_ROWS; drawRoles(); },
    only: (id) => { Object.assign(filter, { tab: "all", agent: id }); agentSelect.value = id; limit = FIRST_ROWS; drawRoles(); q("#hst-roles-title").scrollIntoView?.({ block: "start" }); },
    open: openRole,
    close: closeRole,
    cancel: () => dialog.close(),
  };

  function onClick(event: Event): void {
    const trigger = (event.target as Element).closest<HTMLElement>("[data-act]");
    if (trigger === null) return;
    const { act = "", id = "" } = trigger.dataset;
    const instance = currentInstance(), agent = agentOf(id);
    if (Object.hasOwn(pageActions, act)) pageActions[act]!(id, trigger);
    else if (Object.hasOwn(agentActions, act)) { if (agent !== undefined) agentActions[act]!(agent, trigger); }
    else if (Object.hasOwn(roleActions, act) && instance !== null) roleActions[act]!(instance, trigger);
  }

  function onKeydown(event: KeyboardEvent): void {
    // 搜索框里的 Esc 是清空输入，不关侧栏。
    if (event.key === "Escape" && openId !== null && !dialog.open && event.target !== search) closeRole();
  }

  function onVisibility(): void {
    if (document.visibilityState === "hidden") clearTimeout(timer);
    else if (enabled) void refresh();
  }

  /* ---- 登录状态 ---- */

  function syncAuth(): void {
    const state = store.getState();
    const authed = !expired && (state.status === "pending" || state.status === "active");
    const admin = authed && state.user.permission_level >= ADMIN_LEVEL ? state.user : null;
    enabled = admin !== null;
    main.hidden = !enabled;
    refreshBox.hidden = !enabled;
    gate.hidden = enabled;
    if (admin !== null) {
      if (loadedFor === admin.id) return;
      loadedFor = admin.id;
      draw();
      void refresh();
      return;
    }
    // 退出或失去权限：停止轮询，作废进行中的读取，清掉已显示的数据。
    clearTimeout(timer);
    loadSeq += 1;
    loadedFor = null;
    data = null;
    failed = false;
    dialog.close();
    showRole(null);
    const loading = !expired && state.status === "loading";
    gate.innerHTML = loading ? "<p>账号状态加载中…</p>" : authed ? "<p>页面不存在。</p>" : '<p>请先登录管理员账号。</p><button type="button" class="hst-btn is-main" data-open-login>登录账号</button>';
  }

  root.addEventListener("click", onClick);
  document.addEventListener("keydown", onKeydown);
  document.addEventListener("visibilitychange", onVisibility);
  search.addEventListener("input", () => { filter.query = search.value; limit = FIRST_ROWS; drawRoles(); });
  agentSelect.addEventListener("change", () => { filter.agent = agentSelect.value; limit = FIRST_ROWS; drawRoles(); });
  dialog.addEventListener("submit", (event) => { event.preventDefault(); if (!busy) submitDialog?.(event.target as HTMLFormElement); });
  dialog.addEventListener("cancel", (event) => { if (busy) event.preventDefault(); });
  dialog.addEventListener("close", () => { restoreFocus(dialogOpener); dialogOpener = null; });
  const unsubscribe = store.subscribe(() => { expired = false; syncAuth(); });
  syncAuth();

  return () => {
    enabled = false;
    loadSeq += 1;
    detailSeq += 1;
    clearTimeout(timer);
    clearTimeout(toastTimer);
    unsubscribe();
    root.removeEventListener("click", onClick);
    document.removeEventListener("keydown", onKeydown);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
