/** 托管管理页的只读查询。不读取密码密文；游戏账号只在详情里读出并立即打码。 */
import type { MysqlDatabase, MysqlRow } from '../../db/mysql-client';
import { createDeathRepository } from '../death/repository';
import { KeFailure } from '../types';
import { agentHealth, compareInstances, hostedState, maskAccount, type HostingDetail, type HostingOverview, type InstanceView } from './admin-view';
import { decideFailover } from './policy';
import type { HostedRepository } from './repository';
import type { HostedService } from './service';

const MAX_INSTANCES = 1000;
const RECENT_DEATHS = 5;

const num = (value: unknown): number => (typeof value === 'number' ? value : Number(value));
const numOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : num(value));
const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** 只取摘要用的字段，不把快照全文（每个可达 16KB）传给 Worker；快照损坏时按没有处理。 */
const fromStatus = (path: string, returning = ''): string =>
  `IF(JSON_VALID(s.status_json), JSON_VALUE(s.status_json, '${path}'${returning}), NULL)`;

const SELECT = `SELECT h.instance_id, h.user_id, h.nid, h.desired, h.phase, h.assigned_agent, h.stop_reason, h.retry_at, h.migrating_since,
    h.last_error, h.last_error_at, h.last_error_agent, h.updated_at, c.char_name, c.game_account, u.display_name, u.email, b.reason AS disabled_reason, s.status_at,
    ${fromStatus('$.character.base_level', ' RETURNING UNSIGNED')} AS base_level,
    ${fromStatus('$.character.job_level', ' RETURNING UNSIGNED')} AS job_level,
    ${fromStatus('$.map.name')} AS map_name
  FROM ke_hosted_instances AS h
  INNER JOIN ke_hosted_credentials AS c ON c.id = h.credential_id
  INNER JOIN auth_users AS u ON u.id = h.user_id
  LEFT JOIN ke_hosted_blocks AS b ON b.nid = h.nid AND b.aid = h.aid AND b.cid = h.cid
  LEFT JOIN ke_instance_status AS s ON s.instance_id = h.instance_id`;

function toView(row: MysqlRow): InstanceView {
  const disabledReason = textOrNull(row.disabled_reason);
  const state = hostedState({
    desired: row.desired === 'running' ? 'running' : 'stopped', phase: String(row.phase), assignedAgent: textOrNull(row.assigned_agent),
    migratingSince: numOrNull(row.migrating_since), stopReason: textOrNull(row.stop_reason), disabledReason,
  });
  const failed = state === 'backoff' || state === 'error';
  return {
    id: String(row.instance_id), state, char_name: String(row.char_name), nid: num(row.nid),
    base_level: numOrNull(row.base_level), job_level: numOrNull(row.job_level), map: textOrNull(row.map_name),
    agent_id: textOrNull(row.assigned_agent),
    user: { id: num(row.user_id), display_name: String(row.display_name), email: String(row.email) },
    retry_at: numOrNull(row.retry_at),
    reason: failed ? textOrNull(row.last_error) : null,
    reason_at: failed ? numOrNull(row.last_error_at) : null,
    reason_agent: failed ? textOrNull(row.last_error_agent) : null,
    disabled_reason: disabledReason, status_at: numOrNull(row.status_at),
  };
}

function parseStatus(json: string | null): Record<string, unknown> | null {
  if (json === null) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export interface HostingAdminReads {
  overview(): Promise<HostingOverview>;
  detail(instanceId: string): Promise<HostingDetail>;
}

export function createHostingAdminReads(
  database: MysqlDatabase,
  repository: HostedRepository,
  hosted: HostedService,
  now: () => number = () => Date.now(),
): HostingAdminReads {
  return {
    async overview() {
      const timestamp = now();
      const { agents, evidence } = await repository.transaction(async (tx) => ({ agents: await tx.listAgents(), evidence: await tx.lastHealthEvidence() }));
      const counts = await database.all<MysqlRow>('SELECT assigned_agent, COUNT(*) AS n FROM ke_hosted_instances WHERE assigned_agent IS NOT NULL GROUP BY assigned_agent', []);
      const used = new Map(counts.map((row) => [String(row.assigned_agent), num(row.n)]));
      const rows = await database.all<MysqlRow>(
        `${SELECT} ORDER BY (h.desired = 'running' OR h.assigned_agent IS NOT NULL) DESC, h.updated_at DESC, h.instance_id LIMIT ${MAX_INSTANCES + 1}`, [],
      );
      const { frozen } = decideFailover(agents, timestamp, evidence);
      return {
        server_time_ms: timestamp,
        agents: agents.map((agent) => {
          const health = agentHealth(agent, frozen, timestamp);
          const { load1, load5, load15 } = agent;
          return {
            id: agent.agentId, name: agent.name, health, frozen_reason: health === 'lost_frozen' && frozen !== 'none' ? frozen : null,
            last_seen: agent.lastSeen, version: agent.version, accepting: agent.accepting, max_instances: agent.maxInstances, used: used.get(agent.agentId) ?? 0,
            load: load1 === null || load5 === null || load15 === null ? null : [load1, load5, load15], cpu_cores: agent.cpuCores,
          };
        }),
        instances: rows.slice(0, MAX_INSTANCES).map(toView).sort(compareInstances),
        truncated: rows.length > MAX_INSTANCES,
      };
    },

    async detail(instanceId) {
      const row = await database.first<MysqlRow>(`${SELECT} WHERE h.instance_id = ?`, [instanceId]);
      if (row === null) throw new KeFailure('KE_INSTANCE_NOT_FOUND', 404, '托管实例不存在');
      const view = toView(row);
      const snapshot = await database.first<MysqlRow>('SELECT status_json FROM ke_instance_status WHERE instance_id = ?', [instanceId]);
      const status = parseStatus(textOrNull(snapshot?.status_json));
      const jobId = (status?.character as { job_id?: unknown } | null | undefined)?.job_id;
      const deaths = await createDeathRepository(database).list(instanceId, RECENT_DEATHS);
      const eligibility = await hosted.eligibility(String(view.user.id));
      const siblings = await repository.transaction((tx) => tx.listHostedByUser(view.user.id));
      return {
        instance: { ...view, status, job_id: typeof jobId === 'number' ? jobId : null, game_account_masked: maskAccount(String(row.game_account)) },
        deaths: deaths.map((item) => ({ died_at: item.diedAt, map: item.map, killer_name: item.killerName, skill_name: item.skillName })),
        entitlement: { eligible: eligibility.eligible, hosting_expires_at: eligibility.hosting_expires_at, cap: eligibility.cap, used: eligibility.hosted_count },
        siblings: siblings.filter((item) => item.instanceId !== instanceId).map((item) => ({ id: item.instanceId, char_name: item.charName, state: hostedState(item) })),
      };
    },
  };
}
