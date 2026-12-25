/**
 * 托管管理后台的写操作（/api/v1/admin/ke/hosting）。
 *
 * - 启动、停止、重载以角色所有者的身份走 HostedService，不另写一套规则，因此绕不过权益与额度。
 * - 审计与业务变更同一事务；停用、清空分多步提交，审计与第一步同时提交，重复执行可以补完。
 * - 写审计的事务，第一步都用 lockUsers 锁好操作者与角色所有者，再碰其他表（原因见 lockUsers）。
 */
import type { AdminAuditEntry } from '../../admin/types';
import { KeFailure } from '../types';
import { agentOnline } from './policy';
import type { HostedRepository, HostedRow } from './repository';
import { lockUsers, type HostedAudit, type HostedService } from './service';

export const MAX_AGENT_INSTANCES = 100;
export const MAX_DISABLE_REASON = 200;

export interface AdminActor {
  id: number;
  requestId: string;
}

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

function badRequest(message: string): KeFailure {
  return new KeFailure('KE_BAD_REQUEST', 400, message);
}

function conflict(message: string): KeFailure {
  return new KeFailure('KE_HOSTED_CONFLICT', 409, message);
}

function instanceNotFound(): KeFailure {
  return new KeFailure('KE_INSTANCE_NOT_FOUND', 404, '托管实例不存在');
}

function agentNotFound(): KeFailure {
  return new KeFailure('KE_AGENT_NOT_FOUND', 404, '服务器不存在');
}

const character = (row: HostedRow) => ({ instance_id: row.instanceId, nid: row.nid, aid: row.aid, cid: row.cid });
const describe = (row: HostedRow) => ({ ...character(row), agent_id: row.assignedAgent });

export function createHostingAdminActions(
  repository: HostedRepository,
  hosted: HostedService,
  now: () => number = () => Date.now(),
): HostingAdminActions {
  const entry = (actor: AdminActor, action: string, target: number | null, detail: Record<string, unknown>): AdminAuditEntry => ({
    actor_user_id: actor.id, action, target_user_id: target, detail, request_id: actor.requestId, created_at: now(),
  });
  const auditAs = (actor: AdminActor, action: string): HostedAudit => ({
    actorId: actor.id, write: (tx, row) => tx.audit(entry(actor, action, row.userId, describe(row))),
  });

  async function find(instanceId: string): Promise<HostedRow> {
    const row = await repository.transaction((tx) => tx.findHosted(instanceId));
    if (row === null) throw instanceNotFound();
    return row;
  }

  return {
    async start(actor, instanceId) {
      const { userId } = await find(instanceId);
      return hosted.start(String(userId), instanceId, auditAs(actor, 'ke_hosted_start'));
    },

    async stop(actor, instanceId) {
      const { userId } = await find(instanceId);
      return hosted.stop(String(userId), instanceId, { reason: 'admin', audit: auditAs(actor, 'ke_hosted_stop') });
    },

    async syncConfig(actor, instanceId) {
      const { userId } = await find(instanceId);
      return hosted.syncConfig(String(userId), instanceId, auditAs(actor, 'ke_hosted_sync_config'));
    },

    async disable(actor, instanceId, rawReason) {
      const reason = rawReason.trim();
      if (reason === '' || [...reason].length > MAX_DISABLE_REASON || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(reason)) {
        throw badRequest(`停用原因需要 1～${MAX_DISABLE_REASON} 个字，且不能换行`);
      }
      const { userId } = await find(instanceId);
      // 第一步：停用生效。之后任何账号都不能再登记或启动这个角色。
      const row = await repository.transaction(async (tx) => {
        await lockUsers(tx, userId, actor.id);
        const current = await tx.findHosted(instanceId);
        if (current === null) throw instanceNotFound();
        if (await tx.findBlock(current) === null) {
          await tx.audit(entry(actor, 'ke_hosted_disable', userId, { ...describe(current), reason }));
          await tx.insertBlock(current, reason, actor.id, now());
        }
        return current;
      });
      // 第二步：停掉各账号下仍在运行的同一角色。逐个先锁用户；中断时重复执行或资格检查会补停。
      const notify = new Set<string>();
      for (const target of await repository.transaction((tx) => tx.listRunningByCharacter(row))) {
        await repository.transaction(async (tx) => {
          await tx.ke.lockUser(target.userId);
          const current = await tx.findHosted(target.instanceId);
          if (current === null || current.desired !== 'running') return;
          await tx.markStopped(target.instanceId, 'disabled', now());
          if (current.assignedAgent !== null) notify.add(current.assignedAgent);
        });
      }
      return { notify: [...notify] };
    },

    async enable(actor, instanceId) {
      const { userId } = await find(instanceId);
      await repository.transaction(async (tx) => {
        await lockUsers(tx, userId, actor.id);
        const row = await tx.findHosted(instanceId);
        if (row === null) throw instanceNotFound();
        if (await tx.findBlock(row) === null) return;
        await tx.audit(entry(actor, 'ke_hosted_enable', userId, describe(row)));
        await tx.deleteBlock(row);
      });
    },

    async move(actor, instanceId, targetAgentId) {
      const { userId } = await find(instanceId);
      const timestamp = now();
      return repository.transaction(async (tx) => {
        await lockUsers(tx, userId, actor.id);
        const row = await tx.findHosted(instanceId);
        if (row === null) throw instanceNotFound();
        const agents = await tx.listAgents();
        const target = agents.find((agent) => agent.agentId === targetAgentId);
        if (target === undefined) throw agentNotFound();
        const from = row.assignedAgent;
        if (row.desired !== 'running' || from === null) throw conflict('这个角色没有在服务器上运行，不能换服务器');
        if (row.migratingSince !== null) throw conflict('这个角色已经在换服务器');
        if (from === targetAgentId) throw conflict('这个角色已经在这台服务器上');
        const source = agents.find((agent) => agent.agentId === from);
        if (source === undefined || !agentOnline(source, timestamp)) throw conflict('原服务器失联，等不到退出确认。请等它恢复，或由故障转移自动处理');
        if (!agentOnline(target, timestamp)) throw conflict('目标服务器失联，请换一台');
        if (!target.accepting || target.status !== 'online') throw conflict('目标服务器已暂停接新，请换一台');
        if (target.reserved + await tx.countMovingTo(targetAgentId) >= target.maxInstances) throw conflict('目标服务器已没有空位，请换一台');
        await tx.audit(entry(actor, 'ke_hosted_move', userId, { ...character(row), from, to: targetAgentId }));
        if (!await tx.markMigrating(instanceId, from, targetAgentId, timestamp)) throw conflict('角色状态刚刚变化，请刷新后再试');
        return { notify: [from] };
      });
    },

    async revealAccount(actor, instanceId) {
      const row = await find(instanceId);
      return repository.transaction(async (tx) => {
        await lockUsers(tx, row.userId, actor.id);
        const credential = await tx.findCredential(row.credentialId);
        if (credential === null) throw instanceNotFound();
        // 审计只记“看过哪个角色”，不记账号本身。
        await tx.audit(entry(actor, 'ke_hosted_reveal_account', row.userId, describe(row)));
        return { game_account: credential.gameAccount };
      });
    },

    async updateAgent(actor, agentId, patch) {
      const { accepting, maxInstances } = patch;
      if (accepting === undefined && maxInstances === undefined) throw badRequest('没有要修改的内容');
      if (maxInstances !== undefined && (!Number.isInteger(maxInstances) || maxInstances < 1 || maxInstances > MAX_AGENT_INSTANCES)) {
        throw badRequest(`上限需要是 1～${MAX_AGENT_INSTANCES} 的整数`);
      }
      await repository.transaction(async (tx) => {
        await lockUsers(tx, actor.id);
        const agent = await tx.lockAgent(agentId);
        if (agent === null) throw agentNotFound();
        const before = { accepting: agent.accepting, max_instances: agent.maxInstances };
        const after = { accepting: accepting ?? agent.accepting, max_instances: maxInstances ?? agent.maxInstances };
        await tx.audit(entry(actor, 'ke_agent_update', null, { agent_id: agentId, before, after }));
        await tx.patchAgent(agentId, { accepting: after.accepting, maxInstances: after.max_instances }, now());
      });
    },

    async drain(actor, agentId) {
      const timestamp = now();
      const rows = await repository.transaction(async (tx) => {
        await lockUsers(tx, actor.id);
        const agent = await tx.lockAgent(agentId);
        if (agent === null) throw agentNotFound();
        if (!agentOnline(agent, timestamp)) throw conflict('服务器失联，等不到退出确认，不能清空。超过 33 分钟后角色会自动转到其他服务器');
        const assigned = await tx.listHostedByAgent(agentId);
        await tx.audit(entry(actor, 'ke_agent_drain', null, { agent_id: agentId, before: { accepting: agent.accepting }, instances: assigned.length }));
        await tx.patchAgent(agentId, { accepting: false }, timestamp);
        return assigned;
      });
      let moved = 0;
      for (const row of rows) {
        const marked = await repository.transaction(async (tx) => {
          await tx.ke.lockUser(row.userId);
          return tx.markMigrating(row.instanceId, agentId, null, timestamp);
        });
        if (marked) moved += 1;
      }
      return { moved, notify: moved > 0 ? [agentId] : [] };
    },
  };
}
