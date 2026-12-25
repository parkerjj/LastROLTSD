import type { AgentView, HostingDetail, HostingOverview, InstanceView } from "../src/admin-hosting-api";

export const NOW = 1_800_000_000_000;
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const EVIL = "<img src=x onerror=1>";

export const agentView = (id: string, patch: Partial<AgentView> = {}): AgentView => ({
  id, name: id, health: "online", frozen_reason: null, last_seen: NOW - 20_000, version: "0.1.148", accepting: true, max_instances: 5, used: 0,
  load: [1.02, 0.91, 0.88], cpu_cores: 2, ...patch,
});

export const instanceView = (id: string, patch: Partial<InstanceView> = {}): InstanceView => ({
  id, state: "running", char_name: `角色${id}`, nid: 5, base_level: 98, job_level: 46, map: "prt_fild08", agent_id: "a1",
  user: { id: 54, display_name: "夜雨听风", email: "player54@example.com" }, retry_at: null, reason: null, reason_at: null, reason_agent: null,
  disabled_reason: null, stop_reason: null, status_at: NOW - 2 * MIN, ...patch,
});

export const overviewOf = (instances: InstanceView[], agents: AgentView[] = [agentView("a1")], patch: Partial<HostingOverview> = {}): HostingOverview => ({
  server_time_ms: NOW, agents, instances, truncated: false, ...patch,
});

export const SNAPSHOT = {
  v: 1, character: { name: "角色", base_level: 98, job_level: 46, job_id: 4016 }, vitals: { hp: 8000, hp_max: 9000, sp: 100, sp_max: 420, weight: 300, weight_max: 1000, zeny: 1_268_400 },
  map: { name: "prt_fild08", x: 120, y: 88 }, stats: { elapsed_ms: 6 * HOUR + 5 * MIN, kills: 4321, item_count: 987, zeny_net: 55_000, deaths: 2 },
};

export const detailOf = (instance: InstanceView, patch: Partial<HostingDetail> = {}): HostingDetail => ({
  instance: { ...instance, status: SNAPSHOT, game_account_masked: "pl****54" },
  deaths: [{ died_at: NOW - 3 * HOUR, map: "gl_knt01", killer_name: "深渊骑士", skill_name: "" }],
  entitlement: { eligible: true, hosting_expires_at: NOW + 30 * DAY, cap: 4, used: 2 }, siblings: [], ...patch,
});
