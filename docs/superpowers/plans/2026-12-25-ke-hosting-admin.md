# 托管管理后台（网站侧）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 管理员在 `/account/admin/hosting` 查看并管理三台托管 VPS 与全部托管角色，不再需要写 SQL。

**Architecture:** 业务规则留在现有 `ke/hosted/service.ts`，新增“停用、换服务器、失败原因”三类状态；管理接口是一层薄服务，以角色所有者身份调用现有业务逻辑，并在同一事务写审计。网页是独立懒加载页面，30 秒轮询，角色状态由服务端算好。

**Tech Stack:** Cloudflare Worker + Hono、MySQL 8（mysql2）、Vite/TypeScript（无框架）、vitest + jsdom。

**Spec:** [`docs/superpowers/specs/2026-12-25-ke-hosting-admin-design.md`](../specs/2026-12-25-ke-hosting-admin-design.md)（下称“设计”）；页面稿 [`docs/designs/ke-hosting-admin.html`](../../designs/ke-hosting-admin.html)。

**另一半：** `ke-agent` 的改动在 KoreEngine 仓库 `docs/superpowers/plans/2026-12-25-agent-failure-reason-and-load.md`。本计划可以单独上线，届时“原因”与“平均负载”显示“暂无”。

## Global Constraints

- 文档、注释、界面文案用中文；所有接口文本按纯文本渲染，不得当作 HTML 执行。
- 任何响应、日志、审计都不得出现游戏密码；审计详情不得出现游戏账号。
- 事务加锁顺序：用户行 → 审计写入 → `ke_hosted_blocks` 写入 / `ke_agents` 行。审计表对 `auth_users` 有外键，写审计会锁操作者的用户行；放在后面会与该用户自己的托管操作互相等待。只涉及 VPS 的管理事务，先 `lockUser(操作者)`。
- 数据库是默认的 REPEATABLE READ：凡是要与别的事务分出先后的检查，必须用加锁读（`FOR SHARE`/`FOR UPDATE`）。
- 迁移 034 只新增表、可空列与索引；旧版 Worker 必须能在新结构上继续运行。
- 停用原因 1～200 字；上限 1～100；列表最多 1000 个角色；“在线”= `status=online` 且距上次上报 ≤ 3 分钟。
- 现有用户侧接口的行为不变，设计 6.5 列出的除外。
- 提交只进本地功能分支；推送、合并 `main`、部署都要用户另行授权。

## Review Focus

1. 侧栏开着时，用户删掉了这个角色：下一次刷新后侧栏显示“这个角色已被删除”，不报错、不留可点的按钮（任务 10）。
2. 管理员双击操作按钮：只发出一次请求（任务 10）。
3. 页面开着时登录过期：停止轮询并显示登录入口，不反复请求（任务 9）。
4. VPS 上报的负载畸形（数组长度不对、负数、核数为 0）：租约照常成功，页面显示“暂无”，不出现 `NaN`/`Infinity`（任务 4、9）。
5. 停用原因只有空格，或带控制字符、HTML：空原因返回 400，其余原样显示为文字（任务 5、8、10）。

## 文件划分

| 文件 | 职责 |
| --- | --- |
| 新 `migrations/mysql/034_ke_hosting_admin.sql` | 表结构 |
| 改 `apps/worker/src/ke/hosted/repository.ts` | 新列与新 SQL |
| 改 `apps/worker/src/ke/hosted/policy.ts` | 换服务器时的候选顺序 |
| 改 `apps/worker/src/ke/hosted/service.ts`、`router.ts` | 停用、换服务器、原因、负载 |
| 新 `apps/worker/src/ke/hosted/admin-view.ts` | 纯函数：角色状态、VPS 状态、账号打码、响应类型 |
| 新 `apps/worker/src/ke/hosted/admin-repository.ts` | 管理页的只读查询 |
| 新 `apps/worker/src/ke/hosted/admin-service.ts` | 管理操作与审计 |
| 新 `apps/worker/src/ke/hosted/admin-router.ts` | `/api/v1/admin/ke/hosting` |
| 新 `apps/worker/src/admin/guard.ts` | 从 `admin/router.ts` 提出的管理员门禁 |
| 新 `apps/web/src/admin-hosting-{api,view,page}.ts`、`admin-hosting.css` | 请求与类型 / 纯标记函数 / 轮询与交互 / 样式 |

---

### Task 1: 迁移 034 与仓库层

**Files:**
- Create: `migrations/mysql/034_ke_hosting_admin.sql`、`apps/worker/test/ke-hosting-admin-schema.test.ts`
- Modify: `apps/worker/src/ke/hosted/repository.ts`、`apps/worker/test/helpers/hosted-fake.ts`、`apps/worker/test/ke-hosted-service.test.ts`（`agentRow` 补新字段）

**Interfaces — Produces:**

```ts
export interface CharacterKey { nid: number; aid: number; cid: number }
export interface HostedBlock { reason: string; blockedBy: number | null; createdAt: number }
// AgentRow 增加：load1、load5、load15、cpuCores: number | null
// AgentPatch 增加：load1、load5、load15、cpuCores: number | null；accepting: boolean；maxInstances: number
// HostedRow 增加：moveTarget、lastError、lastErrorAgent: string | null；lastErrorAt: number | null
// HostedListItem 增加：disabledReason: string | null（LEFT JOIN ke_hosted_blocks）
// HostedTx 增加或改签名：
findBlock(key: CharacterKey): Promise<HostedBlock | null>;                                  // FOR SHARE
insertBlock(key: CharacterKey, reason: string, actorId: number, now: number): Promise<void>;
deleteBlock(key: CharacterKey): Promise<boolean>;
listAssignedByCharacter(key: CharacterKey, excludeInstanceId: string): Promise<string[]>;   // FOR SHARE，assigned_agent 非空的实例 id
listRunningByCharacter(key: CharacterKey): Promise<{ instanceId: string; userId: number }[]>;
markMigrating(instanceId: string, fromAgentId: string, target: string | null, now: number): Promise<boolean>; // 替换现有未使用的版本
recordError(instanceId: string, reason: string | null, agentId: string, now: number): Promise<void>;
clearError(instanceId: string): Promise<void>;
audit(entry: AdminAuditEntry): Promise<void>;                                               // 转调 insertAdminAudit(db, entry)
```

假仓库同步实现，并多暴露 `blocks: Map<string, HostedBlock>`（键为 `nid:aid:cid`）与 `audits: AdminAuditEntry[]`。

- [ ] **Step 1: 写结构测试**（沿用 `ke-hosted-schema.test.ts` 的读文件断言方式）

```ts
it('停用表按角色做主键；其余只加可空列与索引', () => {
  expect(ddl).toMatch(/CREATE TABLE ke_hosted_blocks \(/u);
  expect(ddl).toMatch(/PRIMARY KEY \(nid, aid, cid\)/u);
  for (const column of ['load1', 'load5', 'load15', 'cpu_cores', 'move_target', 'last_error', 'last_error_at', 'last_error_agent']) {
    expect(ddl).toMatch(new RegExp(`ADD COLUMN ${column} [^,;]*NULL`, 'u'));
  }
  expect(ddl).toMatch(/ADD (?:INDEX|KEY) idx_ke_hosted_char \(nid, aid, cid\)/u);
  expect(ddl).not.toMatch(/\b(?:DROP|UPDATE|MODIFY)\b/u);
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `pnpm exec vitest run apps/worker/test/ke-hosting-admin-schema.test.ts`
Expected: FAIL，文件不存在。

- [ ] **Step 3: 写迁移**

`ke_hosted_blocks`：`nid/aid/cid INT UNSIGNED NOT NULL`、`reason VARCHAR(200) NOT NULL`、`blocked_by BIGINT UNSIGNED NULL`（外键 `auth_users(id) ON DELETE SET NULL`）、`created_at BIGINT UNSIGNED NOT NULL`。负载三列 `DECIMAL(6,2) NULL`，`cpu_cores SMALLINT UNSIGNED NULL`。`move_target`、`last_error_agent` 用 `CHAR(28) CHARACTER SET ascii COLLATE ascii_bin NULL`，不加外键；`last_error VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL`；`last_error_at BIGINT UNSIGNED NULL`。

- [ ] **Step 4: 实现仓库层**

SQL 里必须满足：
- `markMigrating` 的条件是 `desired='running' AND assigned_agent = ? AND migrating_since IS NULL`；写 `phase='migrating'`、`migrating_since`、`move_target`；返回 `affectedRows === 1`。
- `assign` 增加 `move_target = NULL`；`markStopped` 增加 `move_target = NULL`；`markRunning` 增加清空 `move_target`、`migrating_since` 与三个 `last_error*`。
- `release` **不**清 `move_target`：没有空位排队时，定时任务仍要优先去原定目标。
- `patchAgent` 的 `accepting` 写库前转成 0/1；`DECIMAL` 读出来是字符串，经 `asNullableNumber` 转换。

- [ ] **Step 5: 验证**

Run: `pnpm exec vitest run apps/worker/test/ke-hosting-admin-schema.test.ts apps/worker/test/ke-hosted-service.test.ts && pnpm typecheck && pnpm test:migration`
Expected: 全部通过；现有托管测试不改断言。

- [ ] **Step 6: Commit** — `feat(ke): 托管管理后台的表结构与仓库层`

---

### Task 2: 停用检查与跨账号防双开

**Files:**
- Modify: `apps/worker/src/ke/hosted/service.ts`
- Test: `apps/worker/test/ke-hosted-service.test.ts`

**Interfaces — Consumes:** Task 1 的 `findBlock`、`listAssignedByCharacter`、`disabledReason`。

- [ ] **Step 1: 写测试**

```ts
const BLOCK = { reason: '测试', blockedBy: 1, createdAt: 1 };

it('停用的角色：登记、启动、删除都被拒绝，换个账号也一样', async () => {
  const { service, repo } = setup();
  const { id } = await create(service);
  repo.blocks.set('3:1000001:2000002', BLOCK);
  const denied = { code: 'KE_HOSTED_DISABLED', status: 403, publicMessage: '该角色已被管理员停用' };
  await expect(service.start(String(USER), id)).rejects.toMatchObject(denied);
  await expect(service.remove(String(USER), id)).rejects.toMatchObject(denied);
  await expect(create(service, 1000001, OTHER_USER)).rejects.toMatchObject(denied);
});

it('launch 时发现已停用：拒绝，并把漏停的记录停掉', async () => {
  const { service, repo } = setup();
  const { id } = await create(service);
  await service.start(String(USER), id);
  repo.blocks.set('3:1000001:2000002', BLOCK);
  await expect(service.launch(repo.agents.get(AGENT_A)!, id, 1)).rejects.toMatchObject({ code: 'KE_HOSTED_DISABLED' });
  expect(repo.hosted.get(id)).toMatchObject({ desired: 'stopped', stopReason: 'disabled' });
});

it('换绑后：旧账号的进程退出前，新账号不能启动同一角色', async () => {
  const { service, repo } = setup({ agents: [AGENT_A, AGENT_B] });
  const { id: old } = await create(service);
  await service.start(String(USER), old);
  const agent = repo.agents.get(repo.hosted.get(old)!.assignedAgent!)!;
  await service.stop(String(USER), old);
  const { id: next } = await create(service, 1000001, OTHER_USER);
  await expect(service.start(String(OTHER_USER), next)).rejects.toMatchObject({ code: 'KE_HOSTED_CHARACTER_BUSY' });
  expect(repo.hosted.get(next)!.desired).toBe('stopped');
  await service.report(agent, old, { epoch: 1, phase: 'stopped', retryAt: null });
  await service.start(String(OTHER_USER), next);
  expect(repo.hosted.get(next)!.desired).toBe('running');
});
```

另加两条同类测试：租约对账补停（先 `start`，再写停用行，调用 `lease` 后该实例 `desired` 为 `'stopped'`、`stopReason` 为 `'disabled'`）；`launch` 时另一账号的同角色记录仍有 `assignedAgent`，返回 `KE_CHARACTER_IN_USE`。

- [ ] **Step 2: 运行，确认失败**

Run: `pnpm exec vitest run apps/worker/test/ke-hosted-service.test.ts`
Expected: 新增用例 FAIL。

- [ ] **Step 3: 实现**

- `create`：`lockUser` 之后立即查停用。`remove`：确认归属之后查。
- `start`：在 `findCharacter(..., true)` 之后、`markRunning` 之前，依次检查停用与 `listAssignedByCharacter`；后者非空返回现有的 `KE_HOSTED_CHARACTER_BUSY`。
- `launch`：停用检查放在 `desired` 检查之后，命中则 `markStopped('disabled')` 并以 `denied` 返回（与无资格分支同样写法，保证停止被提交）；双开检查放在现有 I15 检查旁，返回现有的 `KE_CHARACTER_IN_USE`。
- `enforceUser`：先停掉 `disabledReason !== null` 的运行中记录并计入 `stopped`，其余再交给 `planConvergence`。

- [ ] **Step 4: 运行，确认通过** — 命令同 Step 2，Expected: PASS。
- [ ] **Step 5: Commit** — `feat(ke): 托管角色停用检查，并堵住跨账号双开`

---

### Task 3: 换服务器流程

**Files:**
- Modify: `apps/worker/src/ke/hosted/policy.ts`、`service.ts`
- Test: `apps/worker/test/ke-hosted-policy.test.ts`、`ke-hosted-service.test.ts`

**Interfaces — Produces:**

```ts
// policy.ts：prefer 在候选中则排第一；avoid 在候选中则排最后；其余保持原顺序
export function orderForMove(ranked: readonly SchedulableAgent[], prefer: string | null, avoid: string | null): SchedulableAgent[];
```

- [ ] **Step 1: 写测试**（新增常量 `AGENT_C = 'agt_0000000000000000000000c3'`）

```ts
async function migrating(options: { b?: Partial<AgentRow>; c?: Partial<AgentRow> } = {}) {
  const ctx = setup({ agents: [AGENT_A] });
  const { id } = await create(ctx.service);
  await ctx.service.start(String(USER), id);
  ctx.repo.agents.set(AGENT_B, agentRow(AGENT_B, options.b));
  ctx.repo.agents.set(AGENT_C, agentRow(AGENT_C, options.c));
  const marked = await ctx.repo.transaction((tx) => tx.markMigrating(id, AGENT_A, AGENT_B, ctx.now()));
  return { ...ctx, id, marked, agentA: ctx.repo.agents.get(AGENT_A)! };
}
const stopped = { epoch: 1, phase: 'stopped' as const, retryAt: null };
const FULL = { reserved: 5, maxInstances: 5 };

it('旧服务器确认退出前不改派，也不能在旧服务器再次启动', async () => {
  const { service, repo, id, marked, agentA } = await migrating();
  expect(marked).toBe(true);
  const lease = await service.lease(agentA, leaseInput());
  expect(lease.instances).toMatchObject([{ id, desired: 'stopped' }]);
  expect(repo.hosted.get(id)).toMatchObject({ desired: 'running', assignedAgent: AGENT_A });
  await expect(service.launch(agentA, id, 1)).rejects.toMatchObject({ code: 'KE_INSTANCE_NOT_ACTIVE' });
  expect((await service.list(String(USER)))[0]!.phase).toBe('migrating');
  await service.report(agentA, id, stopped);
  expect(repo.hosted.get(id)).toMatchObject({ assignedAgent: AGENT_B, epoch: 2, migratingSince: null, moveTarget: null });
});

it.each([
  ['目标已满时去其他服务器', { b: FULL }, AGENT_C],
  ['其他都满时回到原服务器', { b: FULL, c: FULL }, AGENT_A],
])('%s', async (_name, options, expected) => {
  const { service, repo, id, agentA } = await migrating(options);
  await service.report(agentA, id, stopped);
  expect(repo.hosted.get(id)!.assignedAgent).toBe(expected);
});

it('迁移中点停止：最终是已停止，不会换到新服务器', async () => {
  const { service, repo, id, agentA } = await migrating();
  await service.stop(String(USER), id);
  await service.report(agentA, id, stopped);
  expect(repo.hosted.get(id)).toMatchObject({ desired: 'stopped', assignedAgent: null, phase: 'stopped' });
});
```

`leaseInput()` 是测试内的小工具，返回全空的 `LeaseInput`。再加一条：全部无空位（原服务器 `accepting=false`）时 `phase` 为 `'queued'` 且 `moveTarget` 仍为 `AGENT_B`；之后 B 有空位，`tick()` 把它分到 B。`orderForMove` 另写一个纯函数用例覆盖 prefer、avoid、两者都不在候选中三种情况。

- [ ] **Step 2: 运行，确认失败** — Run: `pnpm exec vitest run apps/worker/test/ke-hosted-policy.test.ts apps/worker/test/ke-hosted-service.test.ts`
- [ ] **Step 3: 实现**

- `schedule(tx, row, timestamp, avoid: string | null = null)` 用 `orderForMove(rankAgents(...), row.moveTarget, avoid)`。
- `report` 的重新排队分支：`avoid` 只在 `row.migratingSince !== null` 时传 `agent.agentId`。
- `lease` 响应：`migratingSince !== null` 时 `desired` 返回 `'stopped'`。
- `launch`、`syncConfig`：`migratingSince !== null` 视同未运行，沿用各自现有的错误码。
- `list`：`desired=running` 且 `migratingSince !== null` 时 `phase` 返回 `'migrating'`，因为库里的 `phase` 会被租约覆盖。

- [ ] **Step 4: 运行，确认通过** — 命令同 Step 2，Expected: PASS。
- [ ] **Step 5: Commit** — `feat(ke): 托管换服务器，等旧进程退出后再分配`

---

### Task 4: 接收失败原因与平均负载

**Files:**
- Modify: `apps/worker/src/ke/hosted/router.ts`（`parseLeaseInput`、`parseReportInput`）、`service.ts`（`lease`、`report`）
- Test: `apps/worker/test/ke-hosted-routes.test.ts`、`ke-hosted-service.test.ts`

**Interfaces — Produces:** `ReportInput.reason: string | null`；`LeaseInput.instances[].reason: string | null`；`LeaseInput.loadAvg: [number, number, number] | null`；`LeaseInput.cpuCores: number | null`。

- [ ] **Step 1: 写测试**

```ts
it('原因与负载格式不对时当作没有，不拒绝整个请求', () => {
  const lease = (capacity: unknown, reason?: unknown) =>
    parseLeaseInput({ capacity, instances: [{ id: INSTANCE, epoch: 1, phase: 'backoff', reason }] });
  expect(lease({ load_avg: [1.02, 0.91, 0.88], cpu_cores: 2 }, 'busy'))
    .toMatchObject({ loadAvg: [1.02, 0.91, 0.88], cpuCores: 2, instances: [{ reason: 'busy' }] });
  for (const load_avg of [[1, 2], [1, 2, -1], [1, 2, 'x'], [1, 2, 10_000], 'high', null]) expect(lease({ load_avg }).loadAvg).toBeNull();
  for (const cpu_cores of [0, -1, 1.5, 1025, '2']) expect(lease({ cpu_cores }).cpuCores).toBeNull();
  for (const reason of ['<b>', 'Busy', 'x'.repeat(33), '', 7]) expect(parseReportInput({ epoch: 1, phase: 'error', reason }).reason).toBeNull();
});
```

现有对 `parseReportInput` 的 `toEqual` 断言，以及测试里直接构造的 `ReportInput`/`LeaseInput`（含 Task 3 的 `stopped`、`leaseInput()`），补上值为 `null` 的新字段。服务测试（先登记并启动，用 `report`/`lease` 驱动），逐条断言 `repo.hosted.get(id)`：

| 操作 | 期望 |
| --- | --- |
| `report` `backoff` + `busy` | `lastError='busy'`，`lastErrorAt=now()`，`lastErrorAgent=AGENT_A` |
| 随后租约 `backoff` + `busy`（时间前进 1 分钟） | `lastErrorAt` 不变 |
| 租约 `backoff` + `ltsd_unreachable` | 三个字段都更新 |
| 租约 `backoff`，没有 `reason` | 不改动 |
| `report` `backoff`，没有 `reason` | `lastError=null` |
| `report` `running` | 三个字段都为 `null` |
| `report` `error` + `credential_error` | `desired='stopped'`、`stopReason='error'`、`lastError='credential_error'` |

再加一条：带 `loadAvg`/`cpuCores` 的租约写入 `repo.agents` 的四个字段；下一次不带时变回 `null`。

- [ ] **Step 2: 运行，确认失败** — Run: `pnpm exec vitest run apps/worker/test/ke-hosted-routes.test.ts apps/worker/test/ke-hosted-service.test.ts`
- [ ] **Step 3: 实现**。`reason` 只接受 `^[a-z_]{1,32}$`；负载每个值须是 `[0, 10000)` 内的有限数（列宽是 `DECIMAL(6,2)`），核数为 1～1024 的整数。
- [ ] **Step 4: 运行，确认通过** — 命令同 Step 2，Expected: PASS。
- [ ] **Step 5: Commit** — `feat(ke): 记录托管失败原因与 VPS 平均负载`

---

### Task 5: 管理操作与审计

**Files:**
- Create: `apps/worker/src/ke/hosted/admin-service.ts`、`apps/worker/test/ke-hosting-admin-service.test.ts`
- Modify: `apps/worker/src/ke/hosted/service.ts`（`start`/`stop`/`syncConfig` 增加可选参数）

**Interfaces — Produces:**

```ts
// service.ts
export type HostedAudit = (tx: HostedTx, row: HostedRow) => Promise<void>;
start(userId: string, instanceId: string, audit?: HostedAudit): Promise<{ notify: string[] }>;
stop(userId: string, instanceId: string, options?: { reason?: 'user' | 'admin'; audit?: HostedAudit }): Promise<{ notify: string[] }>;
syncConfig(userId: string, instanceId: string, audit?: HostedAudit): Promise<{ notify: string[] }>;

// admin-service.ts
export const AGENT_ONLINE_MS = 3 * 60 * 1000;
export interface AdminActor { id: number; requestId: string }
export interface HostingAdminActions {
  start(actor: AdminActor, instanceId: string): Promise<{ notify: string[] }>;
  stop(actor: AdminActor, instanceId: string): Promise<{ notify: string[] }>;
  syncConfig(actor: AdminActor, instanceId: string): Promise<{ notify: string[] }>;
  disable(actor: AdminActor, instanceId: string, reason: string): Promise<{ notify: string[] }>;
  enable(actor: AdminActor, instanceId: string): Promise<void>;
  move(actor: AdminActor, instanceId: string, targetAgentId: string): Promise<{ notify: string[] }>;
  revealAccount(actor: AdminActor, instanceId: string): Promise<{ game_account: string }>;
  updateAgent(actor: AdminActor, agentId: string, patch: { accepting?: boolean; maxInstances?: number }): Promise<void>;
  drain(actor: AdminActor, agentId: string): Promise<{ moved: number; notify: string[] }>;
}
export function createHostingAdminActions(repository: HostedRepository, hosted: HostedService, now?: () => number): HostingAdminActions;
```

审计详情（`target_user_id` 为角色所有者，VPS 操作为 `null`）：

| 动作 | `detail` |
| --- | --- |
| `ke_hosted_start`、`_stop`、`_sync_config`、`_enable`、`_reveal_account` | `{ instance_id, nid, aid, cid, agent_id }` |
| `ke_hosted_disable` | 同上，加 `reason` |
| `ke_hosted_move` | `{ instance_id, nid, aid, cid, from, to }` |
| `ke_agent_update` | `{ agent_id, before: { accepting, max_instances }, after: { … } }` |
| `ke_agent_drain` | `{ agent_id, before: { accepting }, instances }`（`instances` 为当时已分配数） |

- [ ] **Step 1: 写测试**。`running()` 是测试内的小工具：假仓库 + 一台在线的 `AGENT_A` + 已登记并启动的角色（账号 `acct1000001`），返回 `{ actions, service, repo, id }`；`actor = { id: 1, requestId: 'req-1' }`。

```ts
it('停用：写停用行与一条审计，停掉所有账号下运行中的同角色记录；重复执行可以补完且不重复审计', async () => {
  const { actions, repo, id } = await running();
  await actions.disable(actor, id, '  扰乱市场 ');
  expect(repo.blocks.get('3:1000001:2000002')).toMatchObject({ reason: '扰乱市场', blockedBy: 1 });
  expect(repo.hosted.get(id)).toMatchObject({ desired: 'stopped', stopReason: 'disabled' });
  repo.hosted.get(id)!.desired = 'running';
  await actions.disable(actor, id, '扰乱市场');
  expect(repo.hosted.get(id)!.desired).toBe('stopped');
  expect(repo.audits.map((entry) => entry.action)).toEqual(['ke_hosted_disable']);
});

it('查看完整游戏账号会留下审计，审计里没有账号本身', async () => {
  const { actions, repo, id } = await running();
  expect(await actions.revealAccount(actor, id)).toEqual({ game_account: 'acct1000001' });
  expect(repo.audits).toHaveLength(1);
  expect(JSON.stringify(repo.audits)).not.toContain('acct1000001');
});
```

其余用例，每条一个 `it`：

| 场景 | 期望 |
| --- | --- |
| `start`：无资格 / 额度已满 / 角色归他人 / 已停用 | 分别为 `KE_HOSTING_ENTITLEMENT_REQUIRED`、`KE_HOSTED_CAP_REACHED`、`KE_HOSTED_CHARACTER_UNAVAILABLE`、`KE_HOSTED_DISABLED`；`audits` 为空 |
| `start` 已在运行、`stop` 已停止 | 成功、无变化、无审计 |
| `stop` 后用户自己 `start` | `stopReason='admin'`；回执后用户可以启动 |
| `enable` | 停用行消失、一条审计、`desired` 仍为 `'stopped'`；再执行一次无审计 |
| `disable` 原因为空白、201 字、含控制字符 | `KE_BAD_REQUEST` 400 |
| `move` 到离线 / 暂停接新 / 已满 / 同一台 VPS；角色未运行或已在迁移；原 VPS 失联 | `KE_HOSTED_CONFLICT` 409，`migratingSince` 不变，无审计 |
| `move` 成功 | `moveTarget` 正确，`notify` 为原 VPS，审计含 `from`/`to` |
| `updateAgent` 上限 0、101、1.5，或两个字段都没有 | `KE_BAD_REQUEST` 400 |
| `updateAgent` 上限低于已用数量 | 成功，运行中的角色不变 |
| `drain`：2 个运行中、1 个停止中、1 个已在迁移 | `accepting=false`，`moved=2`，另两个不变；再执行 `moved=0` |
| `drain` 失联的 VPS | `KE_HOSTED_CONFLICT` 409，`accepting` 不变 |
| 不存在的实例 / VPS | `KE_INSTANCE_NOT_FOUND` / `KE_AGENT_NOT_FOUND`，404 |

- [ ] **Step 2: 运行，确认失败** — Run: `pnpm exec vitest run apps/worker/test/ke-hosting-admin-service.test.ts`
- [ ] **Step 3: 给现有三个方法加审计回调**。只在状态真的改变时调用；`start` 中必须在 `markRunning` 之后、`schedule` 之前（加锁顺序）。
- [ ] **Step 4: 实现 `admin-service.ts`**

- 角色操作先读出 `userId`，再以 `String(row.userId)` 调用 `hosted.*`。
- `disable`：事务一为 `lockUser(所有者)` → `findBlock` → 不存在时先写审计再 `insertBlock`；提交后 `listRunningByCharacter`，逐个事务 `lockUser` → 重读 → `markStopped('disabled')`。
- `drain`：事务一为 `lockUser(操作者)` → 检查在线 → 写审计 → `lockAgent` → `accepting=false`；提交后逐个事务 `lockUser(所有者)` → `markMigrating(id, agentId, null)`。
- 409 文案直接给管理员看，写明原因，例如“目标服务器已没有空位”“服务器失联，等它恢复或由故障转移处理”。

- [ ] **Step 5: 运行，确认通过** — Run: `pnpm exec vitest run apps/worker/test/ke-hosting-admin-service.test.ts apps/worker/test/ke-hosted-service.test.ts`，Expected: PASS。
- [ ] **Step 6: Commit** — `feat(admin): 托管管理操作与审计`

---

### Task 6: 管理页的读取

**Files:**
- Create: `apps/worker/src/ke/hosted/admin-view.ts`、`admin-repository.ts`、`apps/worker/test/ke-hosting-admin-view.test.ts`

**Interfaces — Produces:**

```ts
// admin-view.ts
export type HostedState = 'stopping' | 'disabled' | 'migrating' | 'queued' | 'starting' | 'backoff' | 'running' | 'error' | 'stopped';
export function hostedState(row: Pick<HostedRow, 'desired' | 'phase' | 'assignedAgent' | 'migratingSince' | 'stopReason'> & { disabledReason: string | null }): HostedState;
export type AgentHealth = 'never' | 'down' | 'online' | 'paused' | 'lost' | 'lost_frozen';
export function agentHealth(agent: Pick<AgentRow, 'status' | 'accepting' | 'lastSeen'>, frozen: FailoverDecision['frozen'], now: number): AgentHealth;
export function maskAccount(account: string): string;   // 前 2 + **** + 后 2；长度 ≤ 4 返回 ****
export interface AgentView {
  id: string; name: string; health: AgentHealth; frozen_reason: 'no_health_evidence' | 'majority_expired' | null;
  last_seen: number | null; version: string | null; accepting: boolean; max_instances: number; used: number;
  load: [number, number, number] | null; cpu_cores: number | null;
}
export interface InstanceView {
  id: string; state: HostedState; char_name: string; nid: number; base_level: number | null; job_level: number | null; map: string | null;
  agent_id: string | null; user: { id: number; display_name: string; email: string };
  retry_at: number | null; reason: string | null; reason_at: number | null; reason_agent: string | null; // 仅 backoff / error 有值
  disabled_reason: string | null; status_at: number | null; updated_at: number;
}
export interface HostingOverview { server_time_ms: number; agents: AgentView[]; instances: InstanceView[]; truncated: boolean }
export interface HostingDetail {
  instance: InstanceView & { status: unknown; job_id: number | null; game_account_masked: string };
  deaths: { died_at: number; map: string; killer_name: string; skill_name: string }[];   // 最近 5 条
  entitlement: { eligible: boolean; hosting_expires_at: number | null; cap: number; used: number };
  siblings: { id: string; char_name: string; state: HostedState }[];
}

// admin-repository.ts
export function createHostingAdminReads(database: MysqlDatabase, repository: HostedRepository, hosted: HostedService, now?: () => number):
  { overview(): Promise<HostingOverview>; detail(instanceId: string): Promise<HostingDetail> };
```

- [ ] **Step 1: 写纯函数测试**

```ts
const base = { desired: 'running', phase: 'running', assignedAgent: 'a', migratingSince: null, stopReason: null, disabledReason: null } as const;
it.each([
  [{ desired: 'stopped', disabledReason: 'x' }, 'stopping'],
  [{ desired: 'stopped', assignedAgent: null, disabledReason: 'x', stopReason: 'error' }, 'disabled'],
  [{ migratingSince: 1, phase: 'backoff' }, 'migrating'],
  [{ assignedAgent: null, phase: 'queued' }, 'queued'],
  [{ phase: 'assigned' }, 'starting'],
  [{ phase: 'starting' }, 'starting'],
  [{ phase: 'backoff' }, 'backoff'],
  [{}, 'running'],
  [{ desired: 'stopped', assignedAgent: null, stopReason: 'error' }, 'error'],
  [{ desired: 'stopped', assignedAgent: null, stopReason: 'user' }, 'stopped'],
] as const)('%o → %s', (patch, expected) => expect(hostedState({ ...base, ...patch })).toBe(expected));
```

`agentHealth`：`lastSeen=null` 且 `status='down'` → `never`；`down` → `down`；恰好 3 分钟 → `online`，`accepting=false` → `paused`；多 1 毫秒 → `lost`，`frozen !== 'none'` → `lost_frozen`；`draining` 按 `paused`。`maskAccount`：`'player54'` → `'pl****54'`，`'abcd'` → `'****'`，`''` → `'****'`。

- [ ] **Step 2: 运行，确认失败** — Run: `pnpm exec vitest run apps/worker/test/ke-hosting-admin-view.test.ts`
- [ ] **Step 3: 实现 `admin-view.ts`，运行到通过**
- [ ] **Step 4: 实现 `admin-repository.ts`**

- 列表 SQL 取 1001 行，按 `(desired='running' OR assigned_agent IS NOT NULL) DESC, updated_at DESC` 排序；多出一行即 `truncated=true`。返回前按设计 5.4 的分组顺序排序。
- 等级、地图在 SQL 中从快照取：`IF(JSON_VALID(s.status_json), JSON_VALUE(s.status_json, '$.map.name'), NULL)`；不把快照全文传给 Worker。
- 联表取停用原因与用户昵称、邮箱；SQL 不得选择 `game_password_enc`。
- `used` 按已分配数量统计，用 `ke_agents.reserved` 之外的实际计数，不依赖被截断的列表。
- 冻结状态用现有 `decideFailover(agents, now, lastHealthEvidence)`；死亡记录用 `createDeathRepository(database).list(id, 5)`；权益用 `hosted.eligibility`；同用户其他角色用 `listHostedByUser`。
- 实例不存在抛现有的 `KE_INSTANCE_NOT_FOUND` 404。快照解析失败时 `status` 为 `null`。

- [ ] **Step 5: 验证** — Run: `pnpm typecheck && pnpm exec vitest run apps/worker/test/ke-hosting-admin-view.test.ts`，Expected: PASS（SQL 由 Task 8 验证）。
- [ ] **Step 6: Commit** — `feat(admin): 托管管理页的读取接口数据`

---

### Task 7: 管理接口与接线

**Files:**
- Create: `apps/worker/src/admin/guard.ts`、`apps/worker/src/ke/hosted/admin-router.ts`、`apps/worker/test/ke-hosting-admin-routes.test.ts`
- Modify: `apps/worker/src/admin/router.ts`（改用提出的门禁，行为不变）、`apps/worker/src/index.ts`

**Interfaces — Produces:**

```ts
// admin/guard.ts：把 registerAdminAccountRoutes 内的 guarded 原样提出，并让 KeFailure 与 AdminFailure 一样按自身状态码返回
export type AdminGuard = (request: Request, write: boolean, work: (actor: { id: number; userId: string }, requestId: string) => Promise<Response>) => Promise<Response>;
export function createAdminGuard(service: Pick<AdminService, 'assertAdmin'>, auth: AdminAuthServices | null): AdminGuard;

// admin-router.ts；deps 为 null 时全部返回“服务暂不可用”
export function registerHostingAdminRoutes(app: Hono<any>, guard: AdminGuard, deps: {
  actions: HostingAdminActions; reads: ReturnType<typeof createHostingAdminReads>; notify(agentIds: readonly string[]): Promise<void>;
} | null): void;
```

路径与请求体见设计 6.4。`drain` 返回 `{ moved }`，`reveal-account` 返回 `{ game_account }`，其余写操作返回 204；全部 `cache-control: no-store`。实例 ID 为 UUID，VPS ID 匹配 `^agt_[0-9a-f]{24}$`，否则 400。

- [ ] **Step 1: 写测试**（仿照 `admin-routes.test.ts` 的 `setup`）。对全部 11 个接口循环断言：未登录 401；普通用户 404 且 `actions`/`reads` 未被调用；写接口 CSRF 失败 403。另断言：`KeFailure('KE_HOSTED_CONFLICT', 409, …)` 原样返回状态码与文案；`disable` 缺 `reason`、`move` 缺 `agent_id`、`PATCH` 传字符串上限均为 400；写操作成功后以返回的 `notify` 调用推送；推送抛错时接口仍返回 204。
- [ ] **Step 2: 运行，确认失败** — Run: `pnpm exec vitest run apps/worker/test/ke-hosting-admin-routes.test.ts`
- [ ] **Step 3: 实现**。`index.ts` 接线与 `ke/hosted/cron.ts` 相同：`resolveAuthConfig(env)` 未启用时 `deps` 传 `null`，否则 `resolveKeConfig(env, authConfig)`；未配置托管密钥时读接口照常可用，`start` 由现有逻辑返回 503。
- [ ] **Step 4: 验证** — Run: `pnpm exec vitest run apps/worker/test/ke-hosting-admin-routes.test.ts apps/worker/test/admin-routes.test.ts apps/worker/test/admin-app-flags.test.ts && pnpm typecheck`，Expected: PASS，现有后台测试不改断言。
- [ ] **Step 5: Commit** — `feat(admin): 托管管理接口`

---

### Task 8: 真实 MySQL 验证

**Files:**
- Create: `tests/integration/ke-hosting-admin-mysql.test.ts`
- Modify: `.github/workflows/ci.yml:59`（加入本文件与现有的 `tests/integration/ke-hosted-mysql.test.ts`；后者目前没有在 CI 运行，而本计划改了它覆盖的 SQL）

- [ ] **Step 1: 写测试**（用 `withAuthTestDatabase`，造数方式照抄 `ke-hosted-mysql.test.ts`）

1. 走通一遍：登记 → 启动 → `launch` → 换服务器 → 旧 VPS 回执 → 落到新 VPS → 停用 → 解除 → 启动；每步核对数据库行，最后核对审计条数与动作名。
2. `overview`/`detail`：有快照、没有快照、快照不是合法 JSON 三种实例都能读出；对两个响应 `JSON.stringify` 后不含游戏密码和完整游戏账号。
3. 审计失败时业务回滚：操作者 ID 不存在（外键报错），`stop` 后 `desired` 仍为 `'running'`。
4. 停用与启动并发各 20 轮（两个独立连接）：两边都结束后 `desired` 一定是 `'stopped'`，且没有未处理的死锁错误（errno 1213）。
5. 同一角色两个账号并发 `start` 20 轮：最多一个成功。
6. 管理员对自己的角色执行 `start` 的同时 `updateAgent`，20 轮：没有死锁。

- [ ] **Step 2: 启动一次性数据库并运行**

```bash
podman run -d --rm --name ltsd-hosting-test -p 127.0.0.1:33306:3306 \
  -e MYSQL_ROOT_PASSWORD=local-root -e MYSQL_DATABASE=ltsd_hosting_test -e MYSQL_USER=ltsd -e MYSQL_PASSWORD=local-only docker.io/library/mysql:8.4.5
until podman exec ltsd-hosting-test mysqladmin ping -h127.0.0.1 -ultsd -plocal-only --silent; do sleep 1; done
env -u MYSQL_URL MYSQL_TEST_URL='mysql://ltsd:local-only@127.0.0.1:33306/ltsd_hosting_test' AUTH_TEST_DB_ALLOW_RESET=1 REQUIRE_AUTH_MYSQL_TESTS=1 \
  pnpm exec vitest run tests/integration/ke-hosting-admin-mysql.test.ts tests/integration/ke-hosted-mysql.test.ts --maxWorkers=1 --no-file-parallelism
```

Expected: PASS。只能指向这个一次性容器：测试会清空目标库。结束后 `podman stop ltsd-hosting-test`。

- [ ] **Step 3: 修正暴露的 SQL 或加锁问题，重跑到通过**
- [ ] **Step 4: Commit** — `test(ke): 托管管理的 MySQL 集成测试并纳入 CI`

---

### Task 9: 页面：查看

**Files:**
- Create: `apps/web/src/admin-hosting-api.ts`、`admin-hosting-view.ts`、`admin-hosting-page.ts`、`admin-hosting.css`、`apps/web/test/admin-hosting-view.test.ts`、`apps/web/test/admin-hosting-page.test.ts`
- Modify: `apps/web/src/main.ts`（路由 `/^\/account\/admin\/hosting\/?$/u`，懒加载）、`apps/web/public/_headers`（两条新路径，与 `/account/admin` 相同）

**Interfaces — Produces:**

```ts
// admin-hosting-api.ts：响应类型与 Task 6 相同
export interface HostingAdminApi {
  overview(): Promise<HostingOverview>;
  detail(id: string): Promise<HostingDetail>;
  act(id: string, action: 'start' | 'stop' | 'sync-config' | 'enable'): Promise<void>;
  disable(id: string, reason: string): Promise<void>;
  move(id: string, agentId: string): Promise<void>;
  reveal(id: string): Promise<string>;
  updateAgent(agentId: string, patch: { accepting?: boolean; max_instances?: number }): Promise<void>;
  drain(agentId: string): Promise<number>;
}
export function createHostingAdminApi(auth: Pick<AuthApiClient, 'sessionRead' | 'sessionRequest'>): HostingAdminApi;
// admin-hosting-page.ts
export function mountAdminHostingPage(root: HTMLElement, deps?: { store?: Pick<AuthStore, 'getState' | 'subscribe'>; api?: HostingAdminApi; now?: () => number; pollMs?: number }): () => void;
```

- [ ] **Step 1: 写视图测试**：设计 5.3 的六种 VPS 状态文案；5.4 的筛选数量与四字段搜索；7.1 原因表逐行；未知原因显示“未知原因（some_code）”；空原因显示“暂无原因”；负载 `null` 或核数 `null` 显示“暂无”；2 核 5 分钟负载 2.00 标红、1.99 不标；`char_name`、`disabled_reason` 为 `<img src=x onerror=1>` 时 DOM 中没有 `img`。
- [ ] **Step 2: 写页面测试**（jsdom，注入假 `api` 与短 `pollMs`）

```ts
it('刷新不打断操作：侧栏、筛选、搜索框内容与焦点都保留', async () => {
  const page = await mountReady();
  page.search('白露'); page.openFirstRow();
  await page.poll();
  expect(page.searchInput().value).toBe('白露');
  expect(page.document.activeElement).toBe(page.searchInput());
  expect(page.drawer().hidden).toBe(false);
});
```

再加：未登录/普通用户不发请求（文案同现有后台页）；标签页隐藏时停止轮询、恢复时立即读一次；读取失败保留旧数据并显示“更新失败，显示的是 X 分钟前的数据”；返回 401 后停止轮询并显示登录入口；`truncated` 显示提示；侧栏无快照显示“还没有状态数据”；点 VPS 名称后只列这台的角色；点名额格子打开对应角色；运行中且快照超过 12 分钟标“数据较旧”；卸载后不再请求。

- [ ] **Step 3: 运行，确认失败** — Run: `pnpm exec vitest run apps/web/test/admin-hosting-view.test.ts apps/web/test/admin-hosting-page.test.ts`
- [ ] **Step 4: 实现**。结构、样式、文案照页面稿，颜色用 `styles.css` 现有变量。快照字段名与 `ke-hosting-panel.ts` 的 `snapshotMarkup` 相同。轮询只重画服务器区、筛选数量、表格主体与侧栏内容，不重建搜索框。
- [ ] **Step 5: 运行，确认通过** — 命令同 Step 3，再跑 `pnpm typecheck && pnpm lint`，Expected: PASS。
- [ ] **Step 6: Commit** — `feat(web): 托管管理页面（查看）`

---

### Task 10: 页面：操作

**Files:**
- Modify: `apps/web/src/admin-hosting-page.ts`、`admin-hosting-view.ts`
- Test: 同 Task 9 的两个测试文件

- [ ] **Step 1: 写测试**

- 设计 5.5 操作表逐状态断言按钮集合；`eligible=false` 时“启动”禁用并显示“离线挂机已到期，续费后才能启动”。
- 停止、停用、换服务器、改上限、清空都先出现确认框，取消时不发请求；停用原因去空格后为空时不能提交，输入框 `maxlength=200`。
- 换服务器：只有 `health='online'` 且有空位、且不是当前这台的 VPS 可选；没有可选项时说明原因。
- 清空确认框：该 VPS 有 24 个运行中，其他可用 VPS 空位共 9 个时，显示“移动 24 个”“空位 9 个”“约 15 个排队”；VPS 失联时按钮禁用。
- 点两次确认只发出一次请求；请求期间按钮禁用。
- 409：显示服务端文案并立即刷新；成功后立即刷新。
- 侧栏打开的角色在刷新后消失：显示“这个角色已被删除”，没有操作按钮。
- “显示”游戏账号后，切换角色或关闭侧栏即清除，重开时重新打码。
- 对话框打开时按 Esc 关闭，焦点回到触发按钮。

- [ ] **Step 2: 运行，确认失败；实现；运行到通过** — 命令同 Task 9 Step 3。
- [ ] **Step 3: 用真实浏览器检查**。`pnpm dev` 起页面并拦截接口返回 73 个角色的假数据，在 1360、768、390 宽度截图：无横向溢出、无控制台错误，与页面稿一致。
- [ ] **Step 4: Commit** — `feat(web): 托管管理页面（操作）`

---

### Task 11: 现有页面的必要改动

**Files:**
- Modify: `apps/worker/src/ke/hosted/service.ts`（`HostedItemView.disabled_reason: string | null`）、`apps/web/src/ke-hosting-panel.ts`、`apps/web/src/admin-page.ts`
- Test: `apps/worker/test/ke-hosted-service.test.ts`、`apps/web/test/ke-hosting-panel.test.ts`、`apps/web/test/admin-page.test.ts`

- [ ] **Step 1: 写测试**

- 用户面板：`stop_reason='admin'` 显示“管理员停止了托管，你可以重新启动。”，仍有启动按钮；`disabled_reason='扰乱市场'` 显示“管理员已停用这个角色：扰乱市场”，没有启动与删除按钮，在 `phase='stopping'` 时同样成立；`phase='migrating'` 显示“正在换到另一台服务器，完成后会自动继续挂机。”；原因里的 HTML 不执行。
- 后台页：管理员看到指向 `/account/admin/hosting` 的“托管管理”链接；`?user=2` 时自动请求 `/api/v1/admin/users/2` 并显示详情；`?user=abc` 忽略；普通用户带该参数不发任何请求。

- [ ] **Step 2: 运行，确认失败；实现；运行到通过** — Run: `pnpm exec vitest run apps/worker/test/ke-hosted-service.test.ts apps/web/test/ke-hosting-panel.test.ts apps/web/test/admin-page.test.ts`
- [ ] **Step 3: Commit** — `feat(web): 用户面板显示管理员停止与停用，后台加入口`

---

### Task 12: 收尾

**Files:**
- Modify: `scripts/ke-agent-register.mjs:28`（上限与提示改为 1–100）、`docs/ke-hosting.md`（管理接口、停用、换服务器规则、登记上限）

- [ ] **Step 1: 改脚本与文档**
- [ ] **Step 2: 全量检查**（互不依赖，可并行）

Run: `pnpm test`；`pnpm typecheck`；`pnpm lint`；`pnpm build`；`pnpm test:docs`；`pnpm test:migration`
Expected: 全部通过；如有失败，先在改动前的提交上确认是否原本就失败。

- [ ] **Step 3: 重跑 Task 8 的 MySQL 测试**，Expected: PASS。
- [ ] **Step 4: 逐条核对设计第 9 节的自动测试清单**，每条都能指出对应的用例。
- [ ] **Step 5: Commit** — `docs(ke): 托管管理后台说明`

上线后的人工确认见设计第 9 节，需用户授权合并后进行。
