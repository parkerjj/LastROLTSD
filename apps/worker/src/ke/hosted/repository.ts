import { makePlaceholders, MysqlDatabaseError, type MysqlDatabase, type MysqlRow } from '../../db/mysql-client';
import { insertAdminAudit } from '../../admin/audit';
import type { AdminAuditEntry } from '../../admin/types';
import { foldHostingEntitlement, queryHostingEntitlements, type HostingEntitlementView } from '../entitlements';
import { txFor, type KeTx } from '../repository';
import type { SchedulableAgent } from './policy';

const ER_DUP_ENTRY = 1062;

export interface AgentRow extends SchedulableAgent {
  name: string;
  pubkey: Uint8Array;
  version: string | null;
  packageId: string | null;
  /** 1、5、15 分钟平均负载；旧版 agent 不上报，为 null。 */
  load1: number | null;
  load5: number | null;
  load15: number | null;
  cpuCores: number | null;
}

/** 游戏角色：停用与跨账号查重都认它，不认某条托管记录。 */
export interface CharacterKey {
  nid: number;
  aid: number;
  cid: number;
}

export interface HostedBlock {
  reason: string;
  blockedBy: number | null;
  createdAt: number;
}

export interface HostedRow {
  instanceId: string;
  userId: number;
  credentialId: number;
  nid: number;
  aid: number;
  cid: number;
  desired: 'running' | 'stopped';
  phase: string;
  assignedAgent: string | null;
  epoch: number;
  launchSeq: number;
  /** 用户点“同步并重载配置”的累计次数；agent 据此通知子进程重新拉配置。 */
  configSyncSeq: number;
  stopReason: string | null;
  retryAt: number | null;
  launchCommands: string[];
  lastReportAt: number | null;
  migratingSince: number | null;
  /** 换服务器时指定的目标；清空时为 null，由调度挑选。 */
  moveTarget: string | null;
  lastError: string | null;
  lastErrorAt: number | null;
  lastErrorAgent: string | null;
  createdAt: number;
}

export interface CredentialRow {
  id: number;
  userId: number;
  nid: number;
  aid: number;
  cid: number;
  charName: string;
  gameAccount: string;
  gamePasswordEnc: Uint8Array;
  keyVersion: number;
}

export interface HostedListItem extends HostedRow {
  charName: string;
  agentName: string | null;
  statusJson: string | null;
  statusAt: number | null;
  /** 该角色被管理员停用的原因；未停用为 null。 */
  disabledReason: string | null;
}

export interface NewHostedToken {
  digest: Uint8Array;
  instanceId: string;
  userId: number;
  epoch: number;
  launchSeq: number;
  credentialVersion: number;
  authVersion: number;
  now: number;
  expiresAt: number;
}

export interface PhaseReport {
  id: string;
  epoch: number;
  phase: string;
  retryAt: number | null;
}

/** 某用户正在运行的托管概况：用于不加锁地预筛“是否需要收敛”。 */
export interface RunningUsage {
  userId: number;
  /** desired=running 的数量，含已被停用的角色。 */
  running: number;
  /** 其中角色已被管理员停用、却仍在运行的数量。 */
  disabled: number;
  hosting: HostingEntitlementView;
}

export interface HostedBearerRecord {
  tokenId: number;
  userId: number;
  instanceId: string;
  epoch: number;
  launchSeq: number;
}

export type AgentPatch = Partial<{
  lastSeen: number;
  memAvailableMb: number | null;
  version: string | null;
  packageId: string | null;
  status: 'online' | 'down' | 'draining';
  rejectUntil: number | null;
  reserved: number;
  load1: number | null;
  load5: number | null;
  load15: number | null;
  cpuCores: number | null;
  accepting: boolean;
  maxInstances: number;
}>;

/** 托管事务：既能用 KeTx 的额度/实例读写（launch 预占名额需要），也有托管自己的表。所有操作都在同一事务里。 */
export interface HostedTx {
  ke: KeTx;
  lockAgent(agentId: string): Promise<AgentRow | null>;
  listAgents(): Promise<AgentRow[]>;
  patchAgent(agentId: string, patch: AgentPatch, now: number): Promise<void>;
  /** 服务端自己计算已预留名额：agent 上报的数字只用于告警，不能反过来改计数。 */
  recomputeReserved(agentId: string, now: number): Promise<number>;
  /** 条件抢占名额；false 表示满了/不在线/暂停接新（evenIfPaused 时忽略暂停接新）。 */
  reserveAgentSlot(agentId: string, evenIfPaused?: boolean): Promise<boolean>;
  /** 正在换往这台、尚未到达的角色数量。 */
  countMovingTo(agentId: string): Promise<number>;
  insertNonce(agentId: string, nonce: string, now: number): Promise<boolean>;

  readUserVersions(userId: number): Promise<{ credentialVersion: number; authVersion: number } | null>;
  countCredentials(userId: number): Promise<number>;
  countHostedRecords(userId: number): Promise<number>;
  insertCredential(row: Omit<CredentialRow, 'id'>, now: number): Promise<number>;
  findCredential(credentialId: number): Promise<CredentialRow | null>;
  insertHosted(row: { instanceId: string; userId: number; credentialId: number; nid: number; aid: number; cid: number }, now: number): Promise<void>;
  findHosted(instanceId: string): Promise<HostedRow | null>;
  listHostedByUser(userId: number): Promise<HostedListItem[]>;
  listHostedByAgent(agentId: string): Promise<HostedRow[]>;
  listQueued(limit: number): Promise<HostedRow[]>;
  listRunningUserIds(limit: number): Promise<number[]>;
  deleteHosted(instanceId: string): Promise<void>;
  /** 置为运行：设置唯一的 active_char_key；同一角色已有运行中的托管记录则返回 false。 */
  markRunning(instanceId: string, now: number): Promise<boolean>;
  markStopped(instanceId: string, reason: string, now: number): Promise<void>;
  /** 请求“同步并重载配置”：序号加 1。只对已分配到 agent 且 desired=running 的实例生效，返回是否生效。 */
  requestConfigSync(instanceId: string, now: number): Promise<boolean>;
  /** 条件分配：仅当仍未分配且 desired=running；epoch 加 1，launch_seq 归零。 */
  assign(instanceId: string, agentId: string, now: number): Promise<boolean>;
  /** 释放归属；toQueue=true 回到 queued（desired 仍是 running），否则落到 stopped。返回原归属。 */
  release(instanceId: string, toQueue: boolean, reason: string | null, now: number): Promise<string | null>;
  bumpLaunchSeq(instanceId: string, now: number): Promise<number>;
  applyReport(instanceId: string, epoch: number, phase: string, retryAt: number | null, now: number): Promise<boolean>;
  /** 批量 applyReport（租约对账用）：phase 与 retryAt 相同的实例合并成一条更新，条件与 applyReport 一致。 */
  applyReports(reports: readonly PhaseReport[], now: number): Promise<void>;
  /** 标记换服务器：仅当 desired=running、仍在 fromAgentId 上且尚未迁移；返回是否生效。 */
  markMigrating(instanceId: string, fromAgentId: string, target: string | null, now: number): Promise<boolean>;
  /** 记录最近一次失败；reason 为 null 表示 agent 没有给出原因。 */
  recordError(instanceId: string, reason: string | null, agentId: string, now: number): Promise<void>;
  clearError(instanceId: string): Promise<void>;
  /** 加锁读：与停用操作分出先后。 */
  findBlock(key: CharacterKey): Promise<HostedBlock | null>;
  insertBlock(key: CharacterKey, reason: string, actorId: number, now: number): Promise<void>;
  deleteBlock(key: CharacterKey): Promise<boolean>;
  /** 加锁读：该角色仍分配在某台 VPS 上的其他托管记录（含停止中、其他账号的）。 */
  listAssignedByCharacter(key: CharacterKey, excludeInstanceId: string): Promise<string[]>;
  listRunningByCharacter(key: CharacterKey): Promise<{ instanceId: string; userId: number }[]>;
  /** 写管理员审计。外键会锁操作者与目标的用户行，必须先于 ke_agents / ke_hosted_blocks 的写入。 */
  audit(entry: AdminAuditEntry): Promise<void>;
  revokeTokens(instanceId: string, now: number): Promise<void>;
  insertToken(token: NewHostedToken): Promise<void>;
  readStatus(instanceId: string): Promise<{ statusJson: string; statusAt: number } | null>;
  /** 最近一次实例心跳时间（任何实例）：Cron 判断 Worker 是否正常的证据。 */
  lastHealthEvidence(): Promise<number | null>;
}

export interface HostedRepository {
  transaction<T>(work: (tx: HostedTx) => Promise<T>): Promise<T>;
  /** 签名校验前取公钥：不进事务、不加锁。 */
  findAgent(agentId: string): Promise<AgentRow | null>;
  readHostedBearer(digest: Uint8Array, now: number): Promise<HostedBearerRecord | null>;
  /** 一次读出多个用户的运行概况：不进事务、不加锁，只能用于预筛；没有运行中托管的用户不在结果里。 */
  readRunningUsage(userIds: readonly number[], now: number): Promise<RunningUsage[]>;
  cleanup(now: number): Promise<void>;
}

function asNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

function asNullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : asNumber(value);
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function bytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  return new Uint8Array(0);
}

function readAgent(row: MysqlRow): AgentRow {
  return {
    agentId: String(row.agent_id),
    name: String(row.name),
    pubkey: bytes(row.pubkey),
    status: String(row.status),
    accepting: asNumber(row.accepting) === 1,
    reserved: asNumber(row.reserved),
    maxInstances: asNumber(row.max_instances),
    memAvailableMb: asNullableNumber(row.mem_available_mb),
    lastSeen: asNullableNumber(row.last_seen),
    rejectUntil: asNullableNumber(row.reject_until),
    version: asNullableString(row.version),
    packageId: asNullableString(row.package_id),
    load1: asNullableNumber(row.load1),
    load5: asNullableNumber(row.load5),
    load15: asNullableNumber(row.load15),
    cpuCores: asNullableNumber(row.cpu_cores),
  };
}

const AGENT_COLUMNS = 'agent_id, name, pubkey, status, accepting, reserved, max_instances, mem_available_mb, last_seen, reject_until, version, package_id, load1, load5, load15, cpu_cores';

function parseCommands(value: unknown): string[] {
  try {
    const parsed: unknown = JSON.parse(String(value));
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) return parsed as string[];
  } catch {
    // fall through
  }
  return ['ai auto'];
}

const HOSTED_COLUMNS = 'instance_id, user_id, credential_id, nid, aid, cid, desired, phase, assigned_agent, epoch, launch_seq, config_sync_seq, stop_reason, retry_at, launch_commands, last_report_at, migrating_since, move_target, last_error, last_error_at, last_error_agent, created_at';

function readHosted(row: MysqlRow): HostedRow {
  return {
    instanceId: String(row.instance_id),
    userId: asNumber(row.user_id),
    credentialId: asNumber(row.credential_id),
    nid: asNumber(row.nid),
    aid: asNumber(row.aid),
    cid: asNumber(row.cid),
    desired: row.desired === 'running' ? 'running' : 'stopped',
    phase: String(row.phase),
    assignedAgent: asNullableString(row.assigned_agent),
    epoch: asNumber(row.epoch),
    launchSeq: asNumber(row.launch_seq),
    configSyncSeq: asNumber(row.config_sync_seq),
    stopReason: asNullableString(row.stop_reason),
    retryAt: asNullableNumber(row.retry_at),
    launchCommands: parseCommands(row.launch_commands),
    lastReportAt: asNullableNumber(row.last_report_at),
    migratingSince: asNullableNumber(row.migrating_since),
    moveTarget: asNullableString(row.move_target),
    lastError: asNullableString(row.last_error),
    lastErrorAt: asNullableNumber(row.last_error_at),
    lastErrorAgent: asNullableString(row.last_error_agent),
    createdAt: asNumber(row.created_at),
  };
}

export function activeCharKey(row: { nid: number; aid: number; cid: number }): string {
  return `${row.nid}:${row.aid}:${row.cid}`;
}

function hostedTxFor(db: MysqlDatabase): HostedTx {
  return {
    ke: txFor(db),

    async lockAgent(agentId) {
      const rows = await db.all<MysqlRow>(`SELECT ${AGENT_COLUMNS} FROM ke_agents WHERE agent_id = ? FOR UPDATE`, [agentId]);
      return rows.length > 0 ? readAgent(rows[0]!) : null;
    },

    async listAgents() {
      return (await db.all<MysqlRow>(`SELECT ${AGENT_COLUMNS} FROM ke_agents ORDER BY agent_id`, [])).map(readAgent);
    },

    async patchAgent(agentId, patch, now) {
      const sets: string[] = [];
      const values: unknown[] = [];
      const map: Record<string, string> = {
        lastSeen: 'last_seen', memAvailableMb: 'mem_available_mb', version: 'version', packageId: 'package_id',
        status: 'status', rejectUntil: 'reject_until', reserved: 'reserved',
        load1: 'load1', load5: 'load5', load15: 'load15', cpuCores: 'cpu_cores', accepting: 'accepting', maxInstances: 'max_instances',
      };
      for (const [key, column] of Object.entries(map)) {
        if (key in patch) {
          sets.push(`${column} = ?`);
          const value = (patch as Record<string, unknown>)[key];
          values.push(typeof value === 'boolean' ? Number(value) : value);
        }
      }
      if (sets.length === 0) return;
      await db.run(`UPDATE ke_agents SET ${sets.join(', ')}, updated_at = ? WHERE agent_id = ?`, [...values, now, agentId]);
    },

    async recomputeReserved(agentId, now) {
      // 先锁 agent 行：并发的 reserveAgentSlot（+1）与随后的 assign 在提交前持有同一把锁，
      // 拿到锁之后再用当前读统计，才不会拿一份过期快照覆盖掉别人刚提交的预留。
      await db.all<MysqlRow>('SELECT agent_id FROM ke_agents WHERE agent_id = ? FOR UPDATE', [agentId]);
      const row = await db.first<MysqlRow>(
        "SELECT COUNT(*) AS n FROM ke_hosted_instances WHERE assigned_agent = ? AND desired = 'running' LOCK IN SHARE MODE",
        [agentId],
      );
      const stopping = await db.first<MysqlRow>(
        "SELECT COUNT(*) AS n FROM ke_hosted_instances WHERE assigned_agent = ? AND desired = 'stopped' LOCK IN SHARE MODE",
        [agentId],
      );
      const total = asNumber(row?.n ?? 0) + asNumber(stopping?.n ?? 0);
      await db.run('UPDATE ke_agents SET reserved = ?, updated_at = ? WHERE agent_id = ?', [total, now, agentId]);
      return total;
    },

    async reserveAgentSlot(agentId, evenIfPaused = false) {
      const result = await db.run(
        "UPDATE ke_agents SET reserved = reserved + 1 WHERE agent_id = ? AND status = 'online' AND (accepting = 1 OR ?) AND reserved < max_instances",
        [agentId, evenIfPaused ? 1 : 0],
      );
      return result.affectedRows === 1;
    },

    async countMovingTo(agentId) {
      const row = await db.first<MysqlRow>('SELECT COUNT(*) AS n FROM ke_hosted_instances WHERE move_target = ?', [agentId]);
      return asNumber(row?.n);
    },

    async insertNonce(agentId, nonce, now) {
      try {
        await db.run('INSERT INTO ke_agent_nonces (agent_id, nonce, seen_at) VALUES (?, ?, ?)', [agentId, nonce, now]);
        return true;
      } catch (error) {
        if (error instanceof MysqlDatabaseError && error.errno === ER_DUP_ENTRY) return false;
        throw error;
      }
    },

    async readUserVersions(userId) {
      const row = await db.first<MysqlRow>('SELECT credential_version, auth_version FROM auth_users WHERE id = ?', [userId]);
      return row === null ? null : { credentialVersion: asNumber(row.credential_version), authVersion: asNumber(row.auth_version) };
    },

    async countCredentials(userId) {
      const row = await db.first<MysqlRow>('SELECT COUNT(*) AS n FROM ke_hosted_credentials WHERE user_id = ?', [userId]);
      return asNumber(row?.n ?? 0);
    },

    async countHostedRecords(userId) {
      const row = await db.first<MysqlRow>(
        "SELECT COUNT(*) AS n FROM ke_hosted_instances WHERE user_id = ? AND (desired = 'running' OR assigned_agent IS NOT NULL)",
        [userId],
      );
      return asNumber(row?.n ?? 0);
    },

    async insertCredential(row, now) {
      const result = await db.run(
        'INSERT INTO ke_hosted_credentials (user_id, nid, aid, cid, char_name, game_account, game_password_enc, key_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [row.userId, row.nid, row.aid, row.cid, row.charName, row.gameAccount, row.gamePasswordEnc, row.keyVersion, now, now],
      );
      return result.insertId;
    },

    async findCredential(credentialId) {
      const row = await db.first<MysqlRow>(
        'SELECT id, user_id, nid, aid, cid, char_name, game_account, game_password_enc, key_version FROM ke_hosted_credentials WHERE id = ?',
        [credentialId],
      );
      return row === null ? null : {
        id: asNumber(row.id), userId: asNumber(row.user_id), nid: asNumber(row.nid), aid: asNumber(row.aid), cid: asNumber(row.cid),
        charName: String(row.char_name), gameAccount: String(row.game_account), gamePasswordEnc: bytes(row.game_password_enc), keyVersion: asNumber(row.key_version),
      };
    },

    async insertHosted(row, now) {
      await db.run(
        "INSERT INTO ke_hosted_instances (instance_id, user_id, credential_id, nid, aid, cid, desired, phase, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'stopped', 'stopped', ?, ?)",
        [row.instanceId, row.userId, row.credentialId, row.nid, row.aid, row.cid, now, now],
      );
    },

    async findHosted(instanceId) {
      const row = await db.first<MysqlRow>(`SELECT ${HOSTED_COLUMNS} FROM ke_hosted_instances WHERE instance_id = ?`, [instanceId]);
      return row === null ? null : readHosted(row);
    },

    async listHostedByUser(userId) {
      const rows = await db.all<MysqlRow>(
        `SELECT h.${HOSTED_COLUMNS.split(', ').join(', h.')}, c.char_name, a.name AS agent_name, s.status_json, s.status_at, b.reason AS disabled_reason
         FROM ke_hosted_instances AS h
         INNER JOIN ke_hosted_credentials AS c ON c.id = h.credential_id
         LEFT JOIN ke_agents AS a ON a.agent_id = h.assigned_agent
         LEFT JOIN ke_instance_status AS s ON s.instance_id = h.instance_id
         LEFT JOIN ke_hosted_blocks AS b ON b.nid = h.nid AND b.aid = h.aid AND b.cid = h.cid
         WHERE h.user_id = ? ORDER BY h.created_at, h.instance_id`,
        [userId],
      );
      return rows.map((row) => ({
        ...readHosted(row),
        charName: String(row.char_name),
        agentName: asNullableString(row.agent_name),
        statusJson: asNullableString(row.status_json),
        statusAt: asNullableNumber(row.status_at),
        disabledReason: asNullableString(row.disabled_reason),
      }));
    },

    async listHostedByAgent(agentId) {
      return (await db.all<MysqlRow>(`SELECT ${HOSTED_COLUMNS} FROM ke_hosted_instances WHERE assigned_agent = ? ORDER BY created_at, instance_id`, [agentId])).map(readHosted);
    },

    async listQueued(limit) {
      return (await db.all<MysqlRow>(
        `SELECT ${HOSTED_COLUMNS} FROM ke_hosted_instances WHERE desired = 'running' AND assigned_agent IS NULL ORDER BY created_at, instance_id LIMIT ?`,
        [limit],
      )).map(readHosted);
    },

    async listRunningUserIds(limit) {
      return (await db.all<MysqlRow>(
        "SELECT DISTINCT user_id FROM ke_hosted_instances WHERE desired = 'running' ORDER BY user_id LIMIT ?",
        [limit],
      )).map((row) => asNumber(row.user_id));
    },

    async deleteHosted(instanceId) {
      await db.run('DELETE FROM ke_hosted_credentials WHERE id = (SELECT credential_id FROM ke_hosted_instances WHERE instance_id = ?)', [instanceId]);
    },

    async markRunning(instanceId, now) {
      const hosted = await db.first<MysqlRow>('SELECT nid, aid, cid FROM ke_hosted_instances WHERE instance_id = ?', [instanceId]);
      if (hosted === null) return false;
      try {
        const result = await db.run(
          "UPDATE ke_hosted_instances SET desired = 'running', phase = 'queued', active_char_key = ?, stop_reason = NULL, retry_at = NULL, assigned_agent = NULL, migrating_since = NULL, move_target = NULL, last_error = NULL, last_error_at = NULL, last_error_agent = NULL, updated_at = ? WHERE instance_id = ? AND desired = 'stopped' AND assigned_agent IS NULL",
          [activeCharKey({ nid: asNumber(hosted.nid), aid: asNumber(hosted.aid), cid: asNumber(hosted.cid) }), now, instanceId],
        );
        return result.affectedRows === 1;
      } catch (error) {
        if (error instanceof MysqlDatabaseError && error.errno === ER_DUP_ENTRY) return false;
        throw error;
      }
    },

    async markStopped(instanceId, reason, now) {
      await db.run(
        "UPDATE ke_hosted_instances SET desired = 'stopped', active_char_key = NULL, phase = CASE WHEN assigned_agent IS NULL THEN 'stopped' ELSE 'stopping' END, stop_reason = ?, retry_at = NULL, move_target = NULL, updated_at = ? WHERE instance_id = ?",
        [reason, now, instanceId],
      );
      await db.run('UPDATE ke_hosted_tokens SET revoked_at = ? WHERE instance_id = ? AND revoked_at IS NULL', [now, instanceId]);
    },

    async requestConfigSync(instanceId, now) {
      const result = await db.run(
        "UPDATE ke_hosted_instances SET config_sync_seq = config_sync_seq + 1, updated_at = ? WHERE instance_id = ? AND desired = 'running' AND assigned_agent IS NOT NULL",
        [now, instanceId],
      );
      return result.affectedRows === 1;
    },

    async assign(instanceId, agentId, now) {
      const result = await db.run(
        "UPDATE ke_hosted_instances SET assigned_agent = ?, epoch = epoch + 1, launch_seq = 0, phase = 'assigned', retry_at = NULL, migrating_since = NULL, move_target = NULL, updated_at = ? WHERE instance_id = ? AND assigned_agent IS NULL AND desired = 'running'",
        [agentId, now, instanceId],
      );
      return result.affectedRows === 1;
    },

    async release(instanceId, toQueue, reason, now) {
      // 不清 move_target：没有空位而排队时，之后的调度仍要优先去原定目标。
      const row = await db.first<MysqlRow>('SELECT assigned_agent FROM ke_hosted_instances WHERE instance_id = ?', [instanceId]);
      const previous = row === null ? null : asNullableString(row.assigned_agent);
      await db.run(
        "UPDATE ke_hosted_instances SET assigned_agent = NULL, phase = ?, retry_at = NULL, migrating_since = NULL, stop_reason = COALESCE(?, stop_reason), updated_at = ? WHERE instance_id = ?",
        [toQueue ? 'queued' : 'stopped', reason, now, instanceId],
      );
      await db.run('UPDATE ke_hosted_tokens SET revoked_at = ? WHERE instance_id = ? AND revoked_at IS NULL', [now, instanceId]);
      return previous;
    },

    async bumpLaunchSeq(instanceId, now) {
      await db.run('UPDATE ke_hosted_instances SET launch_seq = launch_seq + 1, updated_at = ? WHERE instance_id = ?', [now, instanceId]);
      const row = await db.first<MysqlRow>('SELECT launch_seq FROM ke_hosted_instances WHERE instance_id = ?', [instanceId]);
      return asNumber(row?.launch_seq ?? 0);
    },

    async applyReport(instanceId, epoch, phase, retryAt, now) {
      const result = await db.run(
        'UPDATE ke_hosted_instances SET phase = ?, retry_at = ?, last_report_at = ?, updated_at = ? WHERE instance_id = ? AND epoch = ? AND assigned_agent IS NOT NULL',
        [phase, retryAt, now, now, instanceId, epoch],
      );
      return result.affectedRows === 1;
    },

    async applyReports(reports, now) {
      const groups = new Map<string, PhaseReport[]>();
      for (const report of reports) {
        const key = `${report.phase}:${report.retryAt ?? ''}`;
        const group = groups.get(key);
        if (group) group.push(report);
        else groups.set(key, [report]);
      }
      for (const group of groups.values()) {
        // 表小时优化器会改成扫全表，连别台 VPS 的行一起锁住；FORCE INDEX 让它按主键逐行定位。epoch 必须逐个对应，所以再按二元组过滤。
        await db.run(
          `UPDATE ke_hosted_instances FORCE INDEX (PRIMARY) SET phase = ?, retry_at = ?, last_report_at = ?, updated_at = ?
           WHERE instance_id IN (${group.map(() => '?').join(', ')}) AND (instance_id, epoch) IN (${makePlaceholders(group.length, 2)}) AND assigned_agent IS NOT NULL`,
          [group[0]!.phase, group[0]!.retryAt, now, now, ...group.map((report) => report.id), ...group.flatMap((report) => [report.id, report.epoch])],
        );
      }
    },

    async markMigrating(instanceId, fromAgentId, target, now) {
      const result = await db.run(
        "UPDATE ke_hosted_instances SET phase = 'migrating', migrating_since = ?, move_target = ?, updated_at = ? WHERE instance_id = ? AND desired = 'running' AND assigned_agent = ? AND migrating_since IS NULL",
        [now, target, now, instanceId, fromAgentId],
      );
      return result.affectedRows === 1;
    },

    async recordError(instanceId, reason, agentId, now) {
      await db.run('UPDATE ke_hosted_instances SET last_error = ?, last_error_at = ?, last_error_agent = ? WHERE instance_id = ?', [reason, now, agentId, instanceId]);
    },

    async clearError(instanceId) {
      await db.run('UPDATE ke_hosted_instances SET last_error = NULL, last_error_at = NULL, last_error_agent = NULL WHERE instance_id = ?', [instanceId]);
    },

    async findBlock(key) {
      const rows = await db.all<MysqlRow>('SELECT reason, blocked_by, created_at FROM ke_hosted_blocks WHERE nid = ? AND aid = ? AND cid = ? FOR SHARE', [key.nid, key.aid, key.cid]);
      const row = rows[0];
      return row === undefined ? null : { reason: String(row.reason), blockedBy: asNullableNumber(row.blocked_by), createdAt: asNumber(row.created_at) };
    },

    async insertBlock(key, reason, actorId, now) {
      await db.run('INSERT INTO ke_hosted_blocks (nid, aid, cid, reason, blocked_by, created_at) VALUES (?, ?, ?, ?, ?, ?)', [key.nid, key.aid, key.cid, reason, actorId, now]);
    },

    async deleteBlock(key) {
      const result = await db.run('DELETE FROM ke_hosted_blocks WHERE nid = ? AND aid = ? AND cid = ?', [key.nid, key.aid, key.cid]);
      return result.affectedRows === 1;
    },

    async listAssignedByCharacter(key, excludeInstanceId) {
      // 必须走角色索引：把 assigned_agent 条件写进 SQL 时，优化器会改走 idx_ke_hosted_agent，锁住所有已分配的记录。
      // 用排他锁并按同一索引顺序加锁：两个账号同时启动同一角色时排队，而不是互相持有共享锁再升级造成死锁。
      const rows = await db.all<MysqlRow>(
        'SELECT instance_id, assigned_agent FROM ke_hosted_instances FORCE INDEX (idx_ke_hosted_char) WHERE nid = ? AND aid = ? AND cid = ? FOR UPDATE',
        [key.nid, key.aid, key.cid],
      );
      return rows.filter((row) => row.assigned_agent !== null && row.instance_id !== excludeInstanceId).map((row) => String(row.instance_id));
    },

    async listRunningByCharacter(key) {
      const rows = await db.all<MysqlRow>(
        "SELECT instance_id, user_id FROM ke_hosted_instances WHERE nid = ? AND aid = ? AND cid = ? AND desired = 'running'",
        [key.nid, key.aid, key.cid],
      );
      return rows.map((row) => ({ instanceId: String(row.instance_id), userId: asNumber(row.user_id) }));
    },

    audit: (entry) => insertAdminAudit(db, entry),

    async revokeTokens(instanceId, now) {
      await db.run('UPDATE ke_hosted_tokens SET revoked_at = ? WHERE instance_id = ? AND revoked_at IS NULL', [now, instanceId]);
    },

    async insertToken(token) {
      await db.run(
        'INSERT INTO ke_hosted_tokens (token_digest, instance_id, user_id, epoch, launch_seq, credential_version, auth_version, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [token.digest, token.instanceId, token.userId, token.epoch, token.launchSeq, token.credentialVersion, token.authVersion, token.now, token.expiresAt],
      );
    },

    async readStatus(instanceId) {
      const row = await db.first<MysqlRow>('SELECT status_json, status_at FROM ke_instance_status WHERE instance_id = ?', [instanceId]);
      return row === null ? null : { statusJson: String(row.status_json), statusAt: asNumber(row.status_at) };
    },

    async lastHealthEvidence() {
      const row = await db.first<MysqlRow>('SELECT MAX(last_heartbeat_at) AS latest FROM ke_instances WHERE last_heartbeat_at IS NOT NULL', []);
      return asNullableNumber(row?.latest);
    },
  };
}

export function createHostedRepository(database: MysqlDatabase): HostedRepository {
  return {
    transaction: (work) => database.transaction((db) => work(hostedTxFor(db))),

    async findAgent(agentId) {
      const rows = await database.all<MysqlRow>(`SELECT ${AGENT_COLUMNS} FROM ke_agents WHERE agent_id = ?`, [agentId]);
      return rows.length > 0 ? readAgent(rows[0]!) : null;
    },

    async readHostedBearer(digest, now) {
      const row = await database.first<MysqlRow>(
        `SELECT t.id, t.user_id, t.instance_id, t.epoch, t.launch_seq
         FROM ke_hosted_tokens AS t
         INNER JOIN auth_users AS u ON u.id = t.user_id
         WHERE t.token_digest = ?
           AND t.revoked_at IS NULL
           AND t.expires_at > ?
           AND t.credential_version = u.credential_version
           AND t.auth_version = u.auth_version
           AND u.status <> 'DISABLED'
           AND (u.status <> 'ACTIVE' OR u.email_verified_at IS NOT NULL)
         LIMIT 1`,
        [digest, now],
      );
      return row === null ? null : {
        tokenId: asNumber(row.id), userId: asNumber(row.user_id), instanceId: String(row.instance_id),
        epoch: asNumber(row.epoch), launchSeq: asNumber(row.launch_seq),
      };
    },

    async readRunningUsage(userIds, now) {
      if (userIds.length === 0) return [];
      const rows = await database.all<MysqlRow>(
        `SELECT h.user_id, COUNT(*) AS running, COUNT(b.nid) AS disabled
         FROM ke_hosted_instances AS h
         LEFT JOIN ke_hosted_blocks AS b ON b.nid = h.nid AND b.aid = h.aid AND b.cid = h.cid
         WHERE h.desired = 'running' AND h.user_id IN (${userIds.map(() => '?').join(', ')})
         GROUP BY h.user_id ORDER BY h.user_id`,
        [...userIds],
      );
      const hosting = await queryHostingEntitlements(database, userIds, now);
      return rows.map((row) => {
        const userId = asNumber(row.user_id);
        return { userId, running: asNumber(row.running), disabled: asNumber(row.disabled), hosting: hosting.get(userId) ?? foldHostingEntitlement([]) };
      });
    },

    async cleanup(now) {
      await database.run('DELETE FROM ke_agent_nonces WHERE seen_at < ?', [now - 10 * 60 * 1000]);
      await database.run('DELETE FROM ke_hosted_tokens WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)', [now - 24 * 60 * 60 * 1000, now - 24 * 60 * 60 * 1000]);
    },
  };
}
