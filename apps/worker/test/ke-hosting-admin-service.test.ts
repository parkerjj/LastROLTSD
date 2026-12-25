import { describe, expect, it } from 'vitest';
import type { KeConfig } from '../src/ke/config';
import { createHostingAdminActions } from '../src/ke/hosted/admin-service';
import type { AgentRow } from '../src/ke/hosted/repository';
import { createHostedService } from '../src/ke/hosted/service';
import { makeFakeHostedRepository } from './helpers/hosted-fake';

const USER = 10000;
const OTHER_USER = 20000;
const AGENT_A = 'agt_0000000000000000000000a1';
const AGENT_B = 'agt_0000000000000000000000b2';
const CHAR_KEY = '3:1000001:2000002';
const actor = { id: 1, requestId: 'req-1' };
const START = 1_700_000_000_000;

const config: KeConfig = {
  enabled: true, licensePrivateKey: new Uint8Array(48), licenseKeyVersion: '1', coreKey: new Uint8Array(32).fill(9), coreKeyVersion: '3',
  networkKey: new Uint8Array(32).fill(8), networkKeyVersion: '2', buildManifest: null, hostedCredentialKey: new Uint8Array(32).fill(5), hostedCredentialKeyVersion: 1,
};

function agentRow(agentId: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    agentId, name: `vps-${agentId.slice(-2)}`, pubkey: new Uint8Array(32), status: 'online', accepting: true, reserved: 0, maxInstances: 5,
    memAvailableMb: null, lastSeen: START, rejectUntil: null, version: '1', packageId: 'pkg', load1: null, load5: null, load15: null, cpuCores: null, ...overrides,
  };
}

function setup() {
  let nowMs = START;
  const repo = makeFakeHostedRepository();
  for (const user of [USER, OTHER_USER]) {
    repo.ke.entitlements.set(user, { slots: 2, modules: new Set(['core']) });
    repo.ke.hostingModule.set(user, 1);
  }
  repo.agents.set(AGENT_A, agentRow(AGENT_A));
  const service = createHostedService(repo, config, () => nowMs);
  const actions = createHostingAdminActions(repo, service, () => nowMs);
  const add = async (aid = 1000001, userId = USER) =>
    (await service.create(String(userId), { nid: 3, aid, cid: 2000002, charName: `Char${aid}`, gameAccount: `acct${aid}`, gamePassword: `pw-${aid}` })).id;
  const ack = (id: string, phase: 'stopped' | 'error' = 'stopped') =>
    service.report(repo.agents.get(repo.hosted.get(id)!.assignedAgent!)!, id, { epoch: repo.hosted.get(id)!.epoch, phase, retryAt: null });
  return { repo, service, actions, add, ack, advance: (ms: number) => { nowMs += ms; }, now: () => nowMs };
}

async function running() {
  const ctx = setup();
  const id = await ctx.add();
  await ctx.service.start(String(USER), id);
  return { ...ctx, id };
}

const names = (repo: { audits: { action: string }[] }) => repo.audits.map((entry) => entry.action);
const describeRow = (id: string, agent: string | null) => ({ instance_id: id, nid: 3, aid: 1000001, cid: 2000002, agent_id: agent });

describe('启动 / 停止 / 重载：以角色所有者的身份执行', () => {
  it('停止：stop_reason=admin，留一条审计；进程退出后用户可以自己再启动', async () => {
    const { actions, service, repo, id, ack } = await running();
    expect(await actions.stop(actor, id)).toEqual({ notify: [AGENT_A] });
    expect(repo.hosted.get(id)).toMatchObject({ desired: 'stopped', stopReason: 'admin' });
    expect(repo.audits).toEqual([{ actor_user_id: 1, action: 'ke_hosted_stop', target_user_id: USER, detail: describeRow(id, AGENT_A), request_id: 'req-1', created_at: START }]);
    await ack(id);
    await service.start(String(USER), id);
    expect(repo.hosted.get(id)!.desired).toBe('running');
  });

  it('启动与重载各留一条审计；没有实际变化时不留', async () => {
    const { actions, repo, id, ack } = await running();
    await actions.start(actor, id);
    expect(names(repo)).toEqual([]);
    await actions.syncConfig(actor, id);
    expect(repo.hosted.get(id)!.configSyncSeq).toBe(1);
    await actions.stop(actor, id);
    await actions.stop(actor, id);
    await ack(id);
    await actions.stop(actor, id);
    expect(await actions.start(actor, id)).toEqual({ notify: [AGENT_A] });
    expect(names(repo)).toEqual(['ke_hosted_sync_config', 'ke_hosted_stop', 'ke_hosted_start']);
  });

  it('管理员启动不能绕过权益、额度、角色归属与停用', async () => {
    const { actions, service, repo, add } = setup();
    const id = await add();
    const denied = async (code: string) => expect(actions.start(actor, id)).rejects.toMatchObject({ code });
    repo.ke.hostingModule.set(USER, 0);
    await denied('KE_HOSTING_ENTITLEMENT_REQUIRED');
    repo.ke.hostingModule.set(USER, 1);
    repo.ke.characters.set('1000001:2000002:3', { aid: 1000001, cid: 2000002, nid: 3, user_id: OTHER_USER } as never);
    await denied('KE_HOSTED_CHARACTER_UNAVAILABLE');
    repo.ke.characters.clear();
    for (const aid of [1000002, 1000003]) await service.start(String(USER), await add(aid));
    await denied('KE_HOSTED_CAP_REACHED');
    repo.blocks.set(CHAR_KEY, { reason: 'x', blockedBy: 1, createdAt: 1 });
    await denied('KE_HOSTED_DISABLED');
    expect(repo.audits).toEqual([]);
  });
});

describe('停用 / 解除停用', () => {
  it('写停用行与一条审计，停掉运行中的记录；中断后重复执行可以补完，且不重复审计', async () => {
    const { actions, repo, id } = await running();
    expect(await actions.disable(actor, id, '  扰乱市场 ')).toEqual({ notify: [AGENT_A] });
    expect(repo.blocks.get(CHAR_KEY)).toMatchObject({ reason: '扰乱市场', blockedBy: 1 });
    expect(repo.hosted.get(id)).toMatchObject({ desired: 'stopped', stopReason: 'disabled' });
    expect(repo.audits).toMatchObject([{ action: 'ke_hosted_disable', target_user_id: USER, detail: { ...describeRow(id, AGENT_A), reason: '扰乱市场' } }]);
    repo.hosted.get(id)!.desired = 'running';
    await actions.disable(actor, id, '扰乱市场');
    expect(repo.hosted.get(id)!.desired).toBe('stopped');
    expect(names(repo)).toEqual(['ke_hosted_disable']);
  });

  it('从旧账号的记录停用，会停掉新账号下正在运行的同一角色', async () => {
    const { actions, service, repo, add } = setup();
    const old = await add();
    const current = await add(1000001, OTHER_USER);
    await service.start(String(OTHER_USER), current);
    await actions.disable(actor, old, '违规');
    expect(repo.hosted.get(current)).toMatchObject({ desired: 'stopped', stopReason: 'disabled' });
  });

  it('原因必填、最多 200 字、不含控制字符', async () => {
    const { actions, repo, id } = await running();
    for (const reason of ['', '   ', '字'.repeat(201), 'a\nb', 'a\u202Eb']) {
      await expect(actions.disable(actor, id, reason)).rejects.toMatchObject({ code: 'KE_BAD_REQUEST', status: 400 });
    }
    expect(repo.blocks.size).toBe(0);
    await actions.disable(actor, id, '字'.repeat(200));
    expect(repo.blocks.size).toBe(1);
  });

  it('解除后是已停止，不会自动启动；重复解除不留审计', async () => {
    const { actions, service, repo, id, ack } = await running();
    await actions.disable(actor, id, '违规');
    await ack(id);
    await actions.enable(actor, id);
    await actions.enable(actor, id);
    expect(repo.blocks.size).toBe(0);
    expect(repo.hosted.get(id)).toMatchObject({ desired: 'stopped', assignedAgent: null });
    expect(names(repo)).toEqual(['ke_hosted_disable', 'ke_hosted_enable']);
    await service.start(String(USER), id);
    expect(repo.hosted.get(id)!.desired).toBe('running');
  });
});

describe('换服务器', () => {
  const conflict = { code: 'KE_HOSTED_CONFLICT', status: 409 };

  it('标记迁移并留审计，通知原服务器', async () => {
    const { actions, repo, id, now } = await running();
    repo.agents.set(AGENT_B, agentRow(AGENT_B));
    expect(await actions.move(actor, id, AGENT_B)).toEqual({ notify: [AGENT_A] });
    expect(repo.hosted.get(id)).toMatchObject({ desired: 'running', assignedAgent: AGENT_A, migratingSince: now(), moveTarget: AGENT_B });
    expect(repo.audits).toMatchObject([{ action: 'ke_hosted_move', detail: { instance_id: id, nid: 3, aid: 1000001, cid: 2000002, from: AGENT_A, to: AGENT_B } }]);
    await expect(actions.move(actor, id, AGENT_B)).rejects.toMatchObject(conflict);
  });

  it.each<[string, Partial<AgentRow>]>([
    ['离线', { lastSeen: START - 3 * 60_000 - 1 }],
    ['已判故障', { status: 'down' }],
    ['从未上报', { lastSeen: null }],
    ['暂停接新', { accepting: false }],
    ['已满', { reserved: 5 }],
  ])('目标%s时拒绝', async (_name, target) => {
    const { actions, repo, id } = await running();
    repo.agents.set(AGENT_B, agentRow(AGENT_B, target));
    await expect(actions.move(actor, id, AGENT_B)).rejects.toMatchObject(conflict);
    expect(repo.hosted.get(id)!.migratingSince).toBeNull();
    expect(repo.audits).toEqual([]);
  });

  it('空位要减去正在换往目标的角色', async () => {
    const { actions, service, repo, add, id } = await running();
    const second = await add(1000005);
    await service.start(String(USER), second);
    repo.agents.set(AGENT_B, agentRow(AGENT_B, { reserved: 4 }));
    await actions.move(actor, id, AGENT_B);
    await expect(actions.move(actor, second, AGENT_B)).rejects.toMatchObject(conflict);
    expect(repo.hosted.get(second)!.migratingSince).toBeNull();
  });

  it('同一台、原服务器失联、角色没在运行时拒绝；目标不存在是 404', async () => {
    const { actions, repo, id, ack } = await running();
    repo.agents.set(AGENT_B, agentRow(AGENT_B));
    await expect(actions.move(actor, id, AGENT_A)).rejects.toMatchObject(conflict);
    await expect(actions.move(actor, id, 'agt_0000000000000000000000ff')).rejects.toMatchObject({ code: 'KE_AGENT_NOT_FOUND', status: 404 });
    repo.agents.get(AGENT_A)!.lastSeen = START - 3 * 60_000 - 1;
    await expect(actions.move(actor, id, AGENT_B)).rejects.toMatchObject(conflict);
    repo.agents.get(AGENT_A)!.lastSeen = START;
    await actions.stop(actor, id);
    await expect(actions.move(actor, id, AGENT_B)).rejects.toMatchObject(conflict);
    await ack(id);
    await expect(actions.move(actor, id, AGENT_B)).rejects.toMatchObject(conflict);
    expect(names(repo)).toEqual(['ke_hosted_stop']);
  });
});

describe('VPS 设置与清空', () => {
  it('改上限与接新：审计记录改动前后；上限低于已用数量不影响已运行的角色', async () => {
    const { actions, repo, id } = await running();
    await actions.updateAgent(actor, AGENT_A, { accepting: false, maxInstances: 1 });
    expect(repo.agents.get(AGENT_A)).toMatchObject({ accepting: false, maxInstances: 1 });
    expect(repo.audits).toMatchObject([{
      action: 'ke_agent_update', target_user_id: null,
      detail: { agent_id: AGENT_A, before: { accepting: true, max_instances: 5 }, after: { accepting: false, max_instances: 1 } },
    }]);
    expect(repo.hosted.get(id)).toMatchObject({ desired: 'running', assignedAgent: AGENT_A });
    await actions.updateAgent(actor, AGENT_A, { accepting: true });
    expect(repo.agents.get(AGENT_A)).toMatchObject({ accepting: true, maxInstances: 1 });
  });

  it('上限只能是 1～100 的整数，且至少要改一项；不存在的 VPS 是 404', async () => {
    const { actions, repo } = setup();
    for (const patch of [{}, { maxInstances: 0 }, { maxInstances: 101 }, { maxInstances: 1.5 }, { maxInstances: Number.NaN }]) {
      await expect(actions.updateAgent(actor, AGENT_A, patch)).rejects.toMatchObject({ code: 'KE_BAD_REQUEST', status: 400 });
    }
    for (const maxInstances of [1, 100]) await actions.updateAgent(actor, AGENT_A, { maxInstances });
    await expect(actions.updateAgent(actor, AGENT_B, { accepting: true })).rejects.toMatchObject({ code: 'KE_AGENT_NOT_FOUND', status: 404 });
    expect(names(repo)).toEqual(['ke_agent_update', 'ke_agent_update']);
  });

  it('清空：暂停接新，只标记运行中且未迁移的；重复执行可以补完', async () => {
    const { actions, service, repo, add } = setup();
    const ids: string[] = [];
    for (const [aid, user] of [[1000001, USER], [1000002, USER], [1000003, OTHER_USER], [1000004, OTHER_USER]] as const) {
      const id = await add(aid, user);
      await service.start(String(user), id);
      ids.push(id);
    }
    const [first, second, stopping, already] = ids as [string, string, string, string];
    await service.stop(String(OTHER_USER), stopping);
    await repo.transaction((tx) => tx.markMigrating(already, AGENT_A, AGENT_B, 5));
    expect(await actions.drain(actor, AGENT_A)).toEqual({ moved: 2, notify: [AGENT_A] });
    expect(repo.agents.get(AGENT_A)!.accepting).toBe(false);
    for (const id of [first, second]) expect(repo.hosted.get(id)).toMatchObject({ desired: 'running', migratingSince: START, moveTarget: null });
    expect(repo.hosted.get(stopping)).toMatchObject({ desired: 'stopped', migratingSince: null });
    expect(repo.hosted.get(already)).toMatchObject({ migratingSince: 5, moveTarget: AGENT_B });
    expect(repo.audits).toMatchObject([{ action: 'ke_agent_drain', target_user_id: null, detail: { agent_id: AGENT_A, before: { accepting: true }, instances: 4 } }]);
    expect(await actions.drain(actor, AGENT_A)).toEqual({ moved: 0, notify: [] });
  });

  it('失联的 VPS 不能清空：等不到退出确认', async () => {
    const { actions, repo, advance } = await running();
    advance(3 * 60_000 + 1);
    await expect(actions.drain(actor, AGENT_A)).rejects.toMatchObject({ code: 'KE_HOSTED_CONFLICT', status: 409 });
    expect(repo.agents.get(AGENT_A)!.accepting).toBe(true);
    expect(repo.audits).toEqual([]);
  });
});

describe('查看完整游戏账号', () => {
  it('会留下审计，审计里没有账号本身，也没有密码', async () => {
    const { actions, repo, id } = await running();
    expect(await actions.revealAccount(actor, id)).toEqual({ game_account: 'acct1000001' });
    expect(names(repo)).toEqual(['ke_hosted_reveal_account']);
    expect(JSON.stringify(repo.audits)).not.toMatch(/acct1000001|pw-1000001/u);
  });

  it('不存在的实例：所有操作都是 404，且不留审计', async () => {
    const { actions, repo } = setup();
    const id = '11111111-1111-4111-8111-111111111111';
    for (const run of [
      () => actions.start(actor, id), () => actions.stop(actor, id), () => actions.syncConfig(actor, id), () => actions.disable(actor, id, 'x'),
      () => actions.enable(actor, id), () => actions.move(actor, id, AGENT_A), () => actions.revealAccount(actor, id),
    ]) await expect(run()).rejects.toMatchObject({ code: 'KE_INSTANCE_NOT_FOUND', status: 404 });
    expect(repo.audits).toEqual([]);
  });
});
