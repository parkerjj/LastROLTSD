// 托管管理页的接口（/api/v1/admin/ke/hosting）。响应类型与 apps/worker/src/ke/hosted/admin-view.ts 一致。
import type { AuthApiClient } from "./auth/api";
import { UserMessageError } from "./request-error";

export type HostedState = "stopping" | "disabled" | "migrating" | "queued" | "starting" | "backoff" | "running" | "error" | "stopped";
export type AgentHealth = "never" | "down" | "online" | "paused" | "lost" | "lost_frozen";

export interface AgentView {
  id: string;
  name: string;
  health: AgentHealth;
  frozen_reason: "no_health_evidence" | "majority_expired" | null;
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

export type DirectAction = "start" | "stop" | "sync-config" | "enable";

export interface HostingAdminApi {
  overview(): Promise<HostingOverview>;
  detail(id: string): Promise<HostingDetail>;
  act(id: string, action: DirectAction): Promise<void>;
  disable(id: string, reason: string): Promise<void>;
  move(id: string, agentId: string): Promise<void>;
  /** 返回完整游戏账号；服务端每次都会记审计。 */
  reveal(id: string): Promise<string>;
  updateAgent(agentId: string, patch: { accepting?: boolean; max_instances?: number }): Promise<void>;
  /** 返回开始迁移的角色数。 */
  drain(agentId: string): Promise<number>;
}

const BASE = "/api/v1/admin/ke/hosting";

export function createHostingAdminApi(auth: Pick<AuthApiClient, "sessionRead" | "sessionRequest">): HostingAdminApi {
  const instance = (id: string, action = "") => `${BASE}/instances/${encodeURIComponent(id)}${action}`;
  const agent = (id: string, action = "") => `${BASE}/agents/${encodeURIComponent(id)}${action}`;
  return {
    async overview() {
      const body = await auth.sessionRead<HostingOverview>(BASE);
      if (!Array.isArray(body?.agents) || !Array.isArray(body.instances)) throw new UserMessageError("托管服务返回了无效数据，请稍后刷新重试。");
      return body;
    },
    detail: (id) => auth.sessionRead<HostingDetail>(instance(id)),
    async act(id, action) { await auth.sessionRequest<void>(instance(id, `/${action}`), "POST", {}); },
    async disable(id, reason) { await auth.sessionRequest<void>(instance(id, "/disable"), "POST", { reason }); },
    async move(id, agentId) { await auth.sessionRequest<void>(instance(id, "/move"), "POST", { agent_id: agentId }); },
    async reveal(id) { return (await auth.sessionRequest<{ game_account: string }>(instance(id, "/reveal-account"), "POST", {})).game_account; },
    async updateAgent(agentId, patch) { await auth.sessionRequest<void>(agent(agentId), "PATCH", patch); },
    async drain(agentId) { return (await auth.sessionRequest<{ moved: number }>(agent(agentId, "/drain"), "POST", {})).moved; },
  };
}
