// 托管管理后台的 SQL、事务与并发在真实 MySQL 上的验证（迁移 034）。
// 需要 MYSQL_TEST_URL（库名以 _test 结尾）与 AUTH_TEST_DB_ALLOW_RESET=1，会清空并重建该库。
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { MysqlDatabase } from '../../apps/worker/src/db/mysql-client';
import type { KeConfig } from '../../apps/worker/src/ke/config';
import { KE_PERMANENT_MS } from '../../apps/worker/src/ke/entitlements';
import { createHostingAdminReads } from '../../apps/worker/src/ke/hosted/admin-repository';
import { createHostingAdminActions } from '../../apps/worker/src/ke/hosted/admin-service';
import { createHostedRepository } from '../../apps/worker/src/ke/hosted/repository';
import { createHostedService } from '../../apps/worker/src/ke/hosted/service';
import { KeFailure } from '../../apps/worker/src/ke/types';
import { withAuthTestDatabase } from '../helpers/auth-mysql';

const requireMysqlTests = process.env.REQUIRE_AUTH_MYSQL_TESTS === '1';
const runMysqlTests = Boolean(process.env.MYSQL_TEST_URL) || requireMysqlTests;

const AGENT_A = 'agt_0000000000000000000000a1';
const AGENT_B = 'agt_0000000000000000000000b2';
const ROUNDS = 60;

const { privateKey } = generateKeyPairSync('ed25519');
const config: KeConfig = {
  enabled: true, licensePrivateKey: new Uint8Array(privateKey.export({ type: 'pkcs8', format: 'der' })), licenseKeyVersion: '1',
  coreKey: new Uint8Array(32).fill(9), coreKeyVersion: '3', networkKey: new Uint8Array(32).fill(8), networkKeyVersion: '2',
  buildManifest: null, hostedCredentialKey: new Uint8Array(32).fill(5), hostedCredentialKeyVersion: 1,
};

async function insertUser(database: MysqlDatabase, name: string): Promise<number> {
  const { insertId } = await database.run(
    'INSERT INTO auth_users (email, email_normalized, display_name, status, email_verified_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [`${name}@example.test`, `${name}@example.test`, name, 'ACTIVE', 1, 1, 1],
  );
  for (const [resource, quantity] of [['slots', 3], ['module:core', 1], ['module:hosting', 1]] as const) {
    await database.run(
      'INSERT INTO ke_entitlements (user_id, resource, quantity, starts_at, expires_at, source, source_ref, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)',
      [insertId, resource, quantity, 1, 1 + KE_PERMANENT_MS, 'admin', `test:${resource}`, 1],
    );
  }
  return insertId;
}

async function insertAgent(database: MysqlDatabase, id: string, now: number): Promise<void> {
  await database.run(
    "INSERT INTO ke_agents (agent_id, name, pubkey, max_instances, status, accepting, last_seen, created_at, updated_at) VALUES (?, ?, ?, 5, 'online', 1, ?, 1, 1)",
    [id, `vps-${id.slice(-2)}`, Buffer.alloc(32, 1), now],
  );
}

function stack(database: MysqlDatabase, now = Date.now()) {
  const repository = createHostedRepository(database);
  const service = createHostedService(repository, config, () => now);
  const actions = createHostingAdminActions(repository, service, () => now);
  const reads = createHostingAdminReads(database, repository, service, () => now);
  const add = async (userId: number, aid = 1000001) =>
    (await service.create(String(userId), { nid: 3, aid, cid: 2000002, charName: `Char${aid}`, gameAccount: `acct${aid}`, gamePassword: `pw-${aid}` })).id;
  return { repository, service, actions, reads, add, now };
}

const rowOf = async (database: MysqlDatabase, id: string) =>
  (await database.first<Record<string, unknown>>('SELECT desired, phase, assigned_agent, epoch, stop_reason, migrating_since, move_target, last_error FROM ke_hosted_instances WHERE instance_id = ?', [id]))!;
const auditsOf = async (database: MysqlDatabase) =>
  database.all<{ action: string; detail: unknown }>('SELECT action, detail FROM admin_audit_log ORDER BY id');

/** 并发结果里只允许业务拒绝；死锁、超时等数据库错误一律算失败。 */
function assertOnlyBusinessErrors(results: PromiseSettledResult<unknown>[]): void {
  for (const result of results) if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(KeFailure);
}

describe.skipIf(!runMysqlTests)('托管管理后台 × MySQL（迁移 034）', () => {
  it('流程：启动→换服务器→停用→解除→再启动，每步都落库并留审计', async () => {
    await withAuthTestDatabase(async ({ database }) => {
      const { repository, service, actions, add, now } = stack(database);
      const admin = { id: await insertUser(database, 'root'), requestId: 'req-1' };
      const alice = await insertUser(database, 'alice');
      await insertAgent(database, AGENT_A, now);
      const id = await add(alice);
      await actions.start(admin, id);
      await insertAgent(database, AGENT_B, now);
      const agentA = (await repository.findAgent(AGENT_A))!;
      await service.launch(agentA, id, 1);

      await actions.move(admin, id, AGENT_B);
      expect(await rowOf(database, id)).toMatchObject({ desired: 'running', assigned_agent: AGENT_A, move_target: AGENT_B });
      const lease = await service.lease(agentA, {
        version: '1', packageId: 'p', memAvailableMb: null, cleanSlate: false, loadAvg: [1.02, 0.91, 0.88], cpuCores: 2,
        instances: [{ id, epoch: 1, phase: 'backoff', retryAt: null, reason: 'busy' }],
      });
      expect(lease.instances).toMatchObject([{ id, desired: 'stopped' }]);
      expect(await rowOf(database, id)).toMatchObject({ last_error: 'busy' });
      expect(await repository.findAgent(AGENT_A)).toMatchObject({ load1: 1.02, load5: 0.91, load15: 0.88, cpuCores: 2 });
      await service.report(agentA, id, { epoch: 1, phase: 'stopped', retryAt: null });
      expect(await rowOf(database, id)).toMatchObject({ desired: 'running', assigned_agent: AGENT_B, move_target: null, migrating_since: null });

      await actions.disable(admin, id, '测试停用');
      expect(await rowOf(database, id)).toMatchObject({ desired: 'stopped', stop_reason: 'disabled', assigned_agent: AGENT_B });
      await service.report((await repository.findAgent(AGENT_B))!, id, { epoch: 2, phase: 'stopped', retryAt: null });
      await expect(service.start(String(alice), id)).rejects.toMatchObject({ code: 'KE_HOSTED_DISABLED' });
      await expect(service.remove(String(alice), id)).rejects.toMatchObject({ code: 'KE_HOSTED_DISABLED' });
      expect((await repository.transaction((tx) => tx.listHostedByUser(alice)))[0]!.disabledReason).toBe('测试停用');
      await actions.enable(admin, id);
      await actions.updateAgent(admin, AGENT_A, { accepting: false, maxInstances: 7 });
      expect(await repository.findAgent(AGENT_A)).toMatchObject({ accepting: false, maxInstances: 7 });
      await actions.start(admin, id);
      expect(await rowOf(database, id)).toMatchObject({ desired: 'running', assigned_agent: AGENT_B, last_error: null });
      expect(await actions.drain(admin, AGENT_B)).toEqual({ moved: 1, notify: [AGENT_B] });
      expect(await actions.revealAccount(admin, id)).toEqual({ game_account: 'acct1000001' });

      const audits = await auditsOf(database);
      expect(audits.map((entry) => entry.action)).toEqual([
        'ke_hosted_start', 'ke_hosted_move', 'ke_hosted_disable', 'ke_hosted_enable', 'ke_agent_update', 'ke_hosted_start', 'ke_agent_drain', 'ke_hosted_reveal_account',
      ]);
      expect(JSON.stringify(audits)).not.toMatch(/acct1000001|pw-1000001/u);
    });
  }, 120_000);

  it('列表与详情：快照完整、缺失、损坏都能读；不含密码与完整游戏账号', async () => {
    await withAuthTestDatabase(async ({ database }) => {
      const { actions, service, repository, reads, add, now } = stack(database);
      const admin = { id: await insertUser(database, 'root'), requestId: 'req-1' };
      const alice = await insertUser(database, 'alice');
      await insertAgent(database, AGENT_A, now);
      const full = await add(alice, 1000001);
      const none = await add(alice, 1000002);
      const broken = await add(alice, 1000003);
      for (const id of [full, none]) await service.start(String(alice), id);
      await insertAgent(database, AGENT_B, now - 10 * 60_000);
      const status = { v: 1, character: { base_level: 98, job_level: 46, job_id: 4016 }, map: { name: 'prt_fild08', x: 1, y: 2 } };
      const save = (id: string, json: string) => database.run('INSERT INTO ke_instance_status (instance_id, status_json, status_at) VALUES (?, ?, ?)', [id, json, now]);
      await save(full, JSON.stringify(status));
      await save(broken, '{"v":1,');
      const agentA = (await repository.findAgent(AGENT_A))!;
      await service.report(agentA, none, { epoch: 1, phase: 'backoff', retryAt: now + 5, reason: 'busy' });
      await actions.disable(admin, broken, '违规');

      const overview = await reads.overview();
      expect(overview).toMatchObject({ server_time_ms: now, truncated: false });
      expect(overview.agents).toMatchObject([
        { id: AGENT_A, name: 'vps-a1', health: 'online', used: 2, max_instances: 5, load: null, cpu_cores: null, frozen_reason: null },
        { id: AGENT_B, health: 'lost', used: 0 },
      ]);
      expect(overview.instances.map((item) => [item.id, item.state])).toEqual([[none, 'backoff'], [full, 'starting'], [broken, 'disabled']]);
      expect(overview.instances[0]).toMatchObject({ reason: 'busy', reason_at: now, reason_agent: AGENT_A, retry_at: now + 5, map: null, base_level: null, status_at: null });
      expect(overview.instances[1]).toMatchObject({ char_name: 'Char1000001', map: 'prt_fild08', base_level: 98, job_level: 46, agent_id: AGENT_A, user: { id: alice, display_name: 'alice', email: 'alice@example.test' }, reason: null });
      expect(overview.instances[2]).toMatchObject({ disabled_reason: '违规', stop_reason: null, map: null, status_at: now });

      const detail = await reads.detail(full);
      expect(detail).toMatchObject({
        instance: { id: full, state: 'starting', status, game_account_masked: 'ac****01' }, deaths: [],
        entitlement: { eligible: true, cap: 3, used: 2 },
      });
      expect(detail.siblings.map((item) => [item.id, item.state])).toEqual(expect.arrayContaining([[none, 'backoff'], [broken, 'disabled']]));
      expect(detail.siblings).toHaveLength(2);
      expect((await reads.detail(broken)).instance).toMatchObject({ status: null });
      await expect(reads.detail('11111111-1111-4111-8111-111111111111')).rejects.toMatchObject({ code: 'KE_INSTANCE_NOT_FOUND', status: 404 });
      expect(JSON.stringify([overview, detail])).not.toMatch(/acct1000001|pw-100000|password/u);
      await service.stop(String(alice), full);
      expect((await reads.detail(full)).instance).toMatchObject({ state: 'stopping', stop_reason: 'user' });
    });
  }, 120_000);

  it('超过 1000 个角色：保留未停止的，并标明只显示一部分', async () => {
    await withAuthTestDatabase(async ({ database }) => {
      const { reads, service, add, now } = stack(database);
      const alice = await insertUser(database, 'alice');
      const running = await add(alice);
      await service.start(String(alice), running);
      const rows = Array.from({ length: 1000 }, (_, index) => index + 1);
      const uuid = (index: number) => `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`;
      await database.run(
        `INSERT INTO ke_hosted_credentials (id, user_id, nid, aid, cid, char_name, game_account, game_password_enc, key_version, created_at, updated_at) VALUES ${rows.map(() => "(?, ?, 9, ?, 1, 'x', 'x', 'x', 1, 1, 1)").join(', ')}`,
        rows.flatMap((index) => [100_000 + index, alice, index]),
      );
      await database.run(
        `INSERT INTO ke_hosted_instances (instance_id, user_id, credential_id, nid, aid, cid, desired, phase, created_at, updated_at) VALUES ${rows.map(() => "(?, ?, ?, 9, ?, 1, 'stopped', 'stopped', 1, ?)").join(', ')}`,
        rows.flatMap((index) => [uuid(index), alice, 100_000 + index, index, now + 1000 + index]),
      );
      const overview = await reads.overview();
      expect(overview.truncated).toBe(true);
      expect(overview.instances).toHaveLength(1000);
      expect(overview.instances.slice(0, 3).map((item) => item.id)).toEqual([running, uuid(1000), uuid(999)]);
      expect(overview.instances.map((item) => item.id)).not.toContain(uuid(1));
    });
  }, 120_000);

  it('换服务器：空位减去正在换过去的；目标满了就回到已暂停接新的原服务器，计数正确', async () => {
    await withAuthTestDatabase(async ({ database }) => {
      const { repository, service, actions, add, now } = stack(database);
      const admin = { id: await insertUser(database, 'root'), requestId: 'req-1' };
      const alice = await insertUser(database, 'alice');
      await insertAgent(database, AGENT_A, now);
      const first = await add(alice, 1000001);
      const second = await add(alice, 1000002);
      for (const id of [first, second]) await service.start(String(alice), id);
      await insertAgent(database, AGENT_B, now);
      await actions.updateAgent(admin, AGENT_A, { accepting: false });
      await actions.updateAgent(admin, AGENT_B, { maxInstances: 1 });
      await actions.move(admin, first, AGENT_B);
      await expect(actions.move(admin, second, AGENT_B)).rejects.toMatchObject({ code: 'KE_HOSTED_CONFLICT' });

      await database.run('UPDATE ke_agents SET max_instances = 0 WHERE agent_id = ?', [AGENT_B]);
      await service.report((await repository.findAgent(AGENT_A))!, first, { epoch: 1, phase: 'stopped', retryAt: null });
      expect(await rowOf(database, first)).toMatchObject({ desired: 'running', assigned_agent: AGENT_A, epoch: 2, migrating_since: null, move_target: null });
      expect(await repository.findAgent(AGENT_A)).toMatchObject({ accepting: false, reserved: 2 });
      expect(await repository.findAgent(AGENT_B)).toMatchObject({ reserved: 0 });
    });
  }, 120_000);

  it('审计写不进去时，业务变更一起回滚', async () => {
    await withAuthTestDatabase(async ({ database }) => {
      const { actions, service, add, now } = stack(database);
      const alice = await insertUser(database, 'alice');
      await insertAgent(database, AGENT_A, now);
      const id = await add(alice);
      await service.start(String(alice), id);
      const ghost = { id: 999_999, requestId: 'req-1' };
      for (const run of [() => actions.stop(ghost, id), () => actions.disable(ghost, id, 'x'), () => actions.updateAgent(ghost, AGENT_A, { accepting: false }), () => actions.drain(ghost, AGENT_A)]) {
        await expect(run()).rejects.toThrow();
      }
      expect(await rowOf(database, id)).toMatchObject({ desired: 'running', assigned_agent: AGENT_A, migrating_since: null });
      expect(await database.first('SELECT accepting FROM ke_agents WHERE agent_id = ?', [AGENT_A])).toEqual({ accepting: 1 });
      expect(await database.first('SELECT COUNT(*) AS n FROM ke_hosted_blocks')).toMatchObject({ n: 0 });
      expect(await auditsOf(database)).toEqual([]);
    });
  }, 120_000);

  it('停用与用户启动同时发生：最终一定是停止，且没有死锁', async () => {
    await withAuthTestDatabase(async ({ database, createDatabase }) => {
      const user = stack(database);
      const other = stack(createDatabase(), user.now);
      const admin = { id: await insertUser(database, 'root'), requestId: 'req-1' };
      const alice = await insertUser(database, 'alice');
      await insertAgent(database, AGENT_A, user.now);
      const id = await user.add(alice);
      for (let round = 0; round < ROUNDS; round += 1) {
        const results = await Promise.allSettled([user.service.start(String(alice), id), other.actions.disable(admin, id, 'x')]);
        assertOnlyBusinessErrors(results);
        expect(results[1]!.status).toBe('fulfilled');
        const row = await rowOf(database, id);
        expect(row.desired).toBe('stopped');
        if (row.assigned_agent !== null) {
          await user.service.report((await user.repository.findAgent(AGENT_A))!, id, { epoch: Number(row.epoch), phase: 'stopped', retryAt: null });
        }
        await user.actions.enable(admin, id);
      }
    });
  }, 120_000);

  it('两个账号同时启动同一个角色：恰好一个成功，另一个得到明确提示，没有死锁', async () => {
    await withAuthTestDatabase(async ({ database, createDatabase }) => {
      const first = stack(database);
      const second = stack(createDatabase(), first.now);
      const alice = await insertUser(database, 'alice');
      const bob = await insertUser(database, 'bob');
      await insertAgent(database, AGENT_A, first.now);
      const mine = await first.add(alice);
      const theirs = await first.add(bob);
      for (let round = 0; round < ROUNDS; round += 1) {
        const results = await Promise.allSettled([first.service.start(String(alice), mine), second.service.start(String(bob), theirs)]);
        assertOnlyBusinessErrors(results);
        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        const winner = results[0]!.status === 'fulfilled' ? { user: alice, id: mine } : { user: bob, id: theirs };
        await first.service.stop(String(winner.user), winner.id);
        const { epoch } = await rowOf(database, winner.id);
        await first.service.report((await first.repository.findAgent(AGENT_A))!, winner.id, { epoch: Number(epoch), phase: 'stopped', retryAt: null });
      }
    });
  }, 120_000);

  it('管理员启动自己的角色、同时改这台 VPS 的设置：没有死锁', async () => {
    await withAuthTestDatabase(async ({ database, createDatabase }) => {
      const first = stack(database);
      const second = stack(createDatabase(), first.now);
      const third = stack(createDatabase(), first.now);
      const root = await insertUser(database, 'root');
      const admin = { id: root, requestId: 'req-1' };
      const alice = await insertUser(database, 'alice');
      await insertAgent(database, AGENT_A, first.now);
      const own = await first.add(root);
      const other = await first.add(alice, 1000009);
      for (let round = 0; round < ROUNDS; round += 1) {
        const agent = (await first.repository.findAgent(AGENT_A))!;
        assertOnlyBusinessErrors(await Promise.allSettled([
          first.service.start(String(root), own), second.actions.start(admin, other), third.actions.updateAgent(admin, AGENT_A, { maxInstances: 5 + (round % 2) }),
        ]));
        for (const [user, id] of [[root, own], [alice, other]] as const) {
          await first.service.stop(String(user), id);
          const { epoch } = await rowOf(database, id);
          await first.service.report(agent, id, { epoch: Number(epoch), phase: 'stopped', retryAt: null });
        }
      }
    });
  }, 120_000);
});
