import { describe, expect, it } from 'vitest';
import { agentHealth, compareInstances, hostedState, maskAccount, type HostedState, type InstanceView } from '../src/ke/hosted/admin-view';

const NOW = 1_800_000_000_000;
const MIN = 60_000;

describe('角色状态：按顺序取第一个匹配', () => {
  const base = { desired: 'running', phase: 'running', assignedAgent: 'a', migratingSince: null, stopReason: null, disabledReason: null } as const;
  it.each([
    [{ desired: 'stopped', disabledReason: 'x' }, 'stopping'],
    [{ desired: 'stopped', assignedAgent: null, disabledReason: 'x', stopReason: 'error' }, 'disabled'],
    // 停用的第二步中断：旧进程还在，不能显示成已停用。
    [{ disabledReason: 'x' }, 'stopping'],
    [{ disabledReason: 'x', assignedAgent: null }, 'stopping'],
    [{ migratingSince: 1, phase: 'backoff' }, 'migrating'],
    [{ assignedAgent: null, phase: 'queued' }, 'queued'],
    [{ phase: 'assigned' }, 'starting'],
    [{ phase: 'starting' }, 'starting'],
    [{ phase: 'backoff' }, 'backoff'],
    [{}, 'running'],
    [{ desired: 'stopped', assignedAgent: null, stopReason: 'error' }, 'error'],
    [{ desired: 'stopped', assignedAgent: null, stopReason: 'user' }, 'stopped'],
    [{ desired: 'stopped', assignedAgent: null }, 'stopped'],
  ] as const)('%o → %s', (patch, expected) => {
    expect(hostedState({ ...base, ...patch })).toBe(expected);
  });
});

describe('服务器状态', () => {
  const online = { status: 'online', accepting: true, lastSeen: NOW };
  it.each([
    ['新登记后被定时任务标成 down，仍显示还没有上报', { status: 'down', lastSeen: null }, 'none', 'never'],
    ['已判定故障', { status: 'down' }, 'none', 'down'],
    ['恰好 3 分钟仍算在线', { lastSeen: NOW - 3 * MIN }, 'none', 'online'],
    ['超过 3 分钟就是失联', { lastSeen: NOW - 3 * MIN - 1 }, 'none', 'lost'],
    ['失联且熔断生效', { lastSeen: NOW - 40 * MIN }, 'majority_expired', 'lost_frozen'],
    ['在线的不受熔断影响', {}, 'majority_expired', 'online'],
    ['暂停接新', { accepting: false }, 'none', 'paused'],
    ['draining 按暂停接新显示', { status: 'draining' }, 'none', 'paused'],
  ] as const)('%s', (_name, patch, frozen, expected) => {
    expect(agentHealth({ ...online, ...patch }, frozen, NOW)).toBe(expected);
  });
});

it('游戏账号打码：短账号全部打码，不泄露长度', () => {
  expect(maskAccount('player54')).toBe('pl****54');
  expect(maskAccount('abcde')).toBe('ab****de');
  for (const short of ['', 'a', 'abcd']) expect(maskAccount(short)).toBe('****');
});

it('列表顺序：需要处理 → 等待重连 → 排队或切换中 → 其余；在 VPS 上的按角色名，不随租约刷新跳动；不在的保持查询给出的最近更新在前', () => {
  const view = (id: string, state: HostedState, patch: Partial<InstanceView> = {}): InstanceView => ({
    id, state, char_name: id, nid: 3, base_level: null, job_level: null, map: null, agent_id: null,
    user: { id: 1, display_name: 'u', email: 'u@example.test' }, retry_at: null, reason: null, reason_at: null, reason_agent: null, disabled_reason: null, stop_reason: null, status_at: null, ...patch,
  });
  const sorted = [
    view('b-run', 'running', { agent_id: 'a' }), view('z-just-stopped', 'stopped'), view('a-run', 'running', { agent_id: 'a' }), view('moving', 'migrating', { agent_id: 'a' }),
    view('z-queue-new', 'queued'), view('b-disabled', 'disabled'), view('a-queue-old', 'queued'), view('a-stopped-long-ago', 'stopped'),
    view('retry-old', 'backoff', { reason_at: 1, agent_id: 'a' }), view('retry-new', 'backoff', { reason_at: 2, agent_id: 'a' }), view('broken', 'error'),
  ].sort(compareInstances).map((item) => item.id);
  expect(sorted).toEqual(['broken', 'retry-new', 'retry-old', 'z-queue-new', 'a-queue-old', 'moving', 'a-run', 'b-run', 'z-just-stopped', 'b-disabled', 'a-stopped-long-ago']);
});
