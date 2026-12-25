/** 托管管理页的响应类型与纯函数：角色状态、服务器状态、账号打码、排序。状态只在这里判定，网页不自行推断。 */
import { agentOnline, type FailoverDecision } from './policy';
import type { AgentRow, HostedRow } from './repository';

export type HostedState = 'stopping' | 'disabled' | 'migrating' | 'queued' | 'starting' | 'backoff' | 'running' | 'error' | 'stopped';
export type AgentHealth = 'never' | 'down' | 'online' | 'paused' | 'lost' | 'lost_frozen';

export interface AgentView {
  id: string;
  name: string;
  health: AgentHealth;
  frozen_reason: 'no_health_evidence' | 'majority_expired' | null;
  last_seen: number | null;
  version: string | null;
  accepting: boolean;
  max_instances: number;
  used: number;
  load: [number, number, number] | null;
  cpu_cores: number | null;
}

export interface InstanceView {
  id: string;
  state: HostedState;
  char_name: string;
  nid: number;
  base_level: number | null;
  job_level: number | null;
  map: string | null;
  agent_id: string | null;
  user: { id: number; display_name: string; email: string };
  retry_at: number | null;
  /** 仅等待重连、需要处理时有值；null 表示没有原因（旧版 agent）。 */
  reason: string | null;
  reason_at: number | null;
  reason_agent: string | null;
  disabled_reason: string | null;
  stop_reason: string | null;
  status_at: number | null;
}

export interface HostingOverview {
  server_time_ms: number;
  agents: AgentView[];
  instances: InstanceView[];
  truncated: boolean;
}

export interface HostingDetail {
  instance: InstanceView & { status: unknown; game_account_masked: string };
  deaths: { died_at: number; map: string; killer_name: string; skill_name: string }[];
  entitlement: { eligible: boolean; hosting_expires_at: number | null; cap: number; used: number };
  siblings: { id: string; char_name: string; state: HostedState }[];
}

export function hostedState(
  row: Pick<HostedRow, 'desired' | 'phase' | 'assignedAgent' | 'migratingSince' | 'stopReason'> & { disabledReason: string | null },
): HostedState {
  const exited = row.desired === 'stopped' && row.assignedAgent === null;
  // 停用分两步：第二步中断时记录仍是 running，旧进程退出前都不能显示成已停用。
  if (!exited && (row.desired === 'stopped' || row.disabledReason !== null)) return 'stopping';
  if (row.disabledReason !== null) return 'disabled';
  if (row.desired === 'running') {
    if (row.migratingSince !== null) return 'migrating';
    if (row.assignedAgent === null) return 'queued';
    if (row.phase === 'assigned' || row.phase === 'starting') return 'starting';
    return row.phase === 'backoff' ? 'backoff' : 'running';
  }
  return row.stopReason === 'error' ? 'error' : 'stopped';
}

export function agentHealth(agent: Pick<AgentRow, 'status' | 'accepting' | 'lastSeen'>, frozen: FailoverDecision['frozen'], now: number): AgentHealth {
  if (agent.lastSeen === null) return 'never';
  if (agent.status === 'down') return 'down';
  if (!agentOnline(agent, now)) return frozen === 'none' ? 'lost' : 'lost_frozen';
  return agent.accepting && agent.status === 'online' ? 'online' : 'paused';
}

export function maskAccount(account: string): string {
  const chars = [...account];
  return chars.length <= 4 ? '****' : `${chars.slice(0, 2).join('')}****${chars.slice(-2).join('')}`;
}

const GROUP: Record<HostedState, number> = {
  error: 0, backoff: 1, queued: 2, starting: 2, stopping: 2, migrating: 2, running: 3, stopped: 4, disabled: 4,
};

/**
 * 入参须已按最近更新倒序（见 overview 的 SQL）：不在 VPS 上的角色保持这个顺序，刚停止的在前。
 * 在 VPS 上的改按角色名：它们每分钟都被租约刷新，按更新时间排会让行在自动刷新时来回跳。
 */
export function compareInstances(a: InstanceView, b: InstanceView): number {
  return GROUP[a.state] - GROUP[b.state]
    || (b.reason_at ?? 0) - (a.reason_at ?? 0)
    || Number(a.agent_id !== null) - Number(b.agent_id !== null)
    || (a.agent_id === null ? 0 : a.char_name < b.char_name ? -1 : a.char_name > b.char_name ? 1 : a.id < b.id ? -1 : 1);
}
