import type { MysqlDatabase, MysqlRow } from '../db/mysql-client';
import { activeCharKey } from './hosted/repository';
import { findPendingCharacterTransfer, txFor } from './repository';
import { KE_BINDING_EXCLUSIVE_MS, KeFailure, type CharacterReport } from './types';

export type CharacterIdentity = Pick<CharacterReport, 'aid' | 'cid' | 'nid'>;
type DbInteger = number | string;

interface CharacterTransferBinding extends CharacterIdentity {
  source_user_id: string;
  source_bound_at: number | null;
  target_user_id: string;
}

interface BindingRow extends MysqlRow {
  user_id: string | null;
  bound_at: DbInteger | null;
}

interface TransferRequestRow extends MysqlRow {
  aid: DbInteger;
  cid: DbInteger;
  nid: DbInteger;
  source_bound_at: DbInteger | null;
  target_user_id: string;
  status: 'pending' | 'approved' | 'rejected';
}

interface TransferInboxRow extends MysqlRow {
  id: DbInteger;
  aid: DbInteger;
  cid: DbInteger;
  nid: DbInteger;
  char_name: string;
  created_at: DbInteger;
  target_user_id: string;
  display_name: string;
}

export const KE_CHARACTER_BOUND_MESSAGE = '该角色已绑定到其他 LTSD 账号';

export function characterTransferAvailableAt(boundAt: number | null): number | null {
  return boundAt === null ? null : boundAt + KE_BINDING_EXCLUSIVE_MS;
}

function characterValues(character: CharacterIdentity): [number, number, number] {
  return [character.aid, character.cid, character.nid];
}

async function currentBinding(db: MysqlDatabase, character: CharacterIdentity, lock = false): Promise<BindingRow | null> {
  return db.first<BindingRow>(
    `SELECT CAST(user_id AS CHAR) AS user_id, bound_at FROM ke_characters WHERE aid = ? AND cid = ? AND nid = ?${lock ? ' FOR UPDATE' : ''}`,
    characterValues(character),
  );
}

function matchingBinding(row: BindingRow | null, binding: CharacterTransferBinding): boolean {
  return row?.user_id === binding.source_user_id
    && (row.bound_at === null ? null : Number(row.bound_at)) === binding.source_bound_at;
}

function assertAvailable(boundAt: number | null, timestamp: number): void {
  const availableAt = characterTransferAvailableAt(boundAt);
  if (availableAt !== null && timestamp < availableAt) {
    throw new KeFailure('KE_TRANSFER_LOCKED', 409, '角色绑定满 30 天后才可申请换绑', { transfer_available_at: availableAt });
  }
}

function stale(): KeFailure {
  return new KeFailure('KE_TRANSFER_STALE', 409, '该换绑申请已失效，请重新检查角色绑定');
}

async function lockAccounts(db: MysqlDatabase, sourceUserId: string, targetUserId: string): Promise<[string | undefined, string | undefined]> {
  const read = async (userId: string) =>
    (await db.first<{ status: string }>('SELECT status FROM auth_users WHERE id = CAST(? AS UNSIGNED) FOR UPDATE', [userId]))?.status;
  // 与后台转移保持一致，先按账号 ID 顺序加锁，再锁角色，最后读取或更新申请。
  if (BigInt(sourceUserId) < BigInt(targetUserId)) return [await read(sourceUserId), await read(targetUserId)];
  const targetStatus = await read(targetUserId);
  return [await read(sourceUserId), targetStatus];
}

function assertAccountAvailable(sourceStatus: string | undefined, targetStatus: string | undefined): void {
  if (!sourceStatus || !targetStatus || sourceStatus === 'DISABLED' || targetStatus === 'DISABLED') {
    throw new KeFailure('KE_TRANSFER_STALE', 409, '该换绑申请的账号暂不可用');
  }
}

async function stopPreviousHosting(db: MysqlDatabase, binding: CharacterTransferBinding, timestamp: number): Promise<void> {
  const hosted = await db.first<{ instance_id: string }>(
    "SELECT instance_id FROM ke_hosted_instances WHERE active_char_key = ? AND user_id = CAST(? AS UNSIGNED) AND desired = 'running'",
    [activeCharKey(binding), binding.source_user_id],
  );
  if (!hosted) return;
  const running = await db.first<{ instance_id: string }>(
    "SELECT instance_id FROM ke_instances WHERE instance_id = ? AND user_id = CAST(? AS UNSIGNED) AND state = 'ACTIVE'",
    [hosted.instance_id, binding.source_user_id],
  );
  const ke = txFor(db);
  if (running) await ke.markStopped(running.instance_id, timestamp);
  await ke.stopHostedByPolicy(hosted.instance_id, 'character-transferred', timestamp);
}

export function createCharacterTransferService(database: MysqlDatabase, now: () => number) {
  return {
    async request(userId: string, character: CharacterIdentity): Promise<{ id: number; status: 'pending' }> {
      if (!Number.isSafeInteger(Number(userId))) throw new KeFailure('KE_AUTH_FORBIDDEN', 403, '当前账号无法使用 KE 授权');
      const existing = await currentBinding(database, character);
      if (existing?.user_id == null || existing.user_id === userId) {
        throw new KeFailure('KE_TRANSFER_NOT_AVAILABLE', 409, '请重新绑定角色以检查当前归属');
      }
      const binding: CharacterTransferBinding = {
        ...character,
        source_user_id: existing.user_id,
        source_bound_at: existing.bound_at === null ? null : Number(existing.bound_at),
        target_user_id: userId,
      };
      return database.transaction(async (db) => {
        const [sourceStatus, targetStatus] = await lockAccounts(db, binding.source_user_id, userId);
        assertAccountAvailable(sourceStatus, targetStatus);
        if (!matchingBinding(await currentBinding(db, character, true), binding)) throw stale();
        const timestamp = now();
        assertAvailable(binding.source_bound_at, timestamp);
        const pending = await findPendingCharacterTransfer(db, character, userId);
        if (pending !== null) return { id: pending, status: 'pending' };
        const result = await db.run(
          `INSERT INTO ke_character_transfer_requests (aid, cid, nid, source_user_id, source_bound_at, target_user_id, created_at)
           VALUES (?, ?, ?, CAST(? AS UNSIGNED), ?, CAST(? AS UNSIGNED), ?)`,
          [...characterValues(binding), binding.source_user_id, binding.source_bound_at, userId, timestamp],
        );
        return { id: result.insertId, status: 'pending' };
      });
    },

    async list(userId: string) {
      const rows = await database.all<TransferInboxRow>(
        `SELECT r.id, r.aid, r.cid, r.nid, c.char_name, r.created_at, CAST(r.target_user_id AS CHAR) AS target_user_id, u.display_name
         FROM ke_character_transfer_requests AS r
         INNER JOIN ke_characters AS c ON c.aid = r.aid AND c.cid = r.cid AND c.nid = r.nid
           AND c.user_id = r.source_user_id AND c.bound_at <=> r.source_bound_at
         INNER JOIN auth_users AS u ON u.id = r.target_user_id AND u.status <> 'DISABLED'
         WHERE r.source_user_id = CAST(? AS UNSIGNED) AND r.status = 'pending' ORDER BY r.id DESC LIMIT 100`,
        [userId],
      );
      return { requests: rows.map(row => ({
        id: Number(row.id), aid: Number(row.aid), cid: Number(row.cid), nid: Number(row.nid),
        char_name: row.char_name, created_at: Number(row.created_at),
        target_user: { id: row.target_user_id, display_name: row.display_name },
      })) };
    },

    async decide(userId: string, id: number, approve: boolean): Promise<void> {
      const query = `SELECT aid, cid, nid, source_bound_at, CAST(target_user_id AS CHAR) AS target_user_id, status
        FROM ke_character_transfer_requests WHERE id = ? AND source_user_id = CAST(? AS UNSIGNED)`;
      const request = await database.first<TransferRequestRow>(query, [id, userId]);
      if (!request) throw new KeFailure('KE_TRANSFER_NOT_FOUND', 404, '未找到该换绑申请');
      const decision = approve ? 'approved' : 'rejected';
      if (request.status === decision) return;
      if (request.status !== 'pending') throw stale();
      const binding: CharacterTransferBinding = {
        aid: Number(request.aid), cid: Number(request.cid), nid: Number(request.nid),
        source_user_id: userId, target_user_id: request.target_user_id,
        source_bound_at: request.source_bound_at === null ? null : Number(request.source_bound_at),
      };
      await database.transaction(async (db) => {
        const [sourceStatus, targetStatus] = await lockAccounts(db, userId, binding.target_user_id);
        const current = await currentBinding(db, binding, true);
        const lockedRequest = await db.first<TransferRequestRow>(`${query} FOR UPDATE`, [id, userId]);
        if (lockedRequest?.status === decision) return;
        if (lockedRequest?.status !== 'pending' || !matchingBinding(current, binding)) throw stale();
        const timestamp = now();
        if (approve) {
          assertAccountAvailable(sourceStatus, targetStatus);
          assertAvailable(binding.source_bound_at, timestamp);
          await db.run(
            'UPDATE ke_characters SET user_id = CAST(? AS UNSIGNED), bound_at = ?, updated_at = ? WHERE aid = ? AND cid = ? AND nid = ?',
            [binding.target_user_id, timestamp, timestamp, ...characterValues(binding)],
          );
          await stopPreviousHosting(db, binding, timestamp);
        }
        await db.run('UPDATE ke_character_transfer_requests SET status = ?, decided_at = ? WHERE id = ?', [decision, timestamp, id]);
      });
    },
  };
}
