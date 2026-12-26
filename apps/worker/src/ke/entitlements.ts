import type { MysqlDatabase, MysqlRow } from '../db/mysql-client';
import type { HostingEntitlement } from './hosted/policy';

/** KE 权益：实例额度与可用模块，均由 ke_entitlements 流水按「当前时刻」实时求和得出。 */

/** 「永久」权益的有效期：99 年。 */
export const KE_PERMANENT_MS = 99 * 365 * 24 * 60 * 60 * 1000;

export const KE_RESOURCE_SLOTS = 'slots';
export const KE_MODULE_PREFIX = 'module:';
export const KE_CORE_MODULE = 'core';
/** 脱机版模块：允许 bind 下发 network 模块密钥，并在 license.key_versions 里带 network。 */
export const KE_STANDALONE_MODULE = 'standalone';
/**
 * 离线挂机功能（付费，50 元/月）：账号可以把实例交给托管服务器长期挂机。
 * 拥有它期间同时具备脱机版（standalone）能力，到期/退款后一起失效（“包含式”赠送，见 foldEntitlements）。
 */
export const KE_HOSTING_MODULE = 'hosting';

export interface KeEntitlements {
  /** auto 实例额度；负数流水可能让总和为负，这里钳到 0。 */
  slots: number;
  /** 生效中的模块名（不含 `module:` 前缀）。 */
  modules: ReadonlySet<string>;
}

export interface ResourceTotal {
  resource: string;
  total: number;
}

/**
 * 把「有效流水按 resource 求和」的结果折算成权益：额度钳到 0，模块总和 > 0 才生效。
 * 离线挂机（hosting）包含脱机版（standalone）：购买离线挂机即赠送等时长的脱机版，
 * 这里不额外写赠送流水，而是在生效模块里直接补上 standalone，退款/到期自然同步。
 */
export function foldEntitlements(totals: readonly ResourceTotal[]): KeEntitlements {
  let slots = 0;
  const modules = new Set<string>();
  for (const { resource, total } of totals) {
    if (resource === KE_RESOURCE_SLOTS) slots = Math.max(0, total);
    else if (resource.startsWith(KE_MODULE_PREFIX) && total > 0) modules.add(resource.slice(KE_MODULE_PREFIX.length));
  }
  if (modules.has(KE_HOSTING_MODULE)) modules.add(KE_STANDALONE_MODULE);
  return { slots, modules };
}

/**
 * 账号在 now 时刻生效的额度与模块：对有效流水（未撤销、starts_at <= now < expires_at）在 SQL 里按 resource 求和后折算。
 * KE 授权与管理后台共用这一个查询，口径保持一致，也不受任何展示用的分页 / 截断影响。
 */
export async function queryEntitlements(db: Pick<MysqlDatabase, 'all'>, userId: number | string, now: number): Promise<KeEntitlements> {
  const rows = await db.all<MysqlRow>(
    'SELECT resource, SUM(quantity) AS total FROM ke_entitlements WHERE user_id = ? AND starts_at <= ? AND expires_at > ? AND revoked_at IS NULL GROUP BY resource',
    [userId, now, now],
  );
  return foldEntitlements(rows.map((row) => ({ resource: String(row.resource), total: Number(row.total) })));
}

/**
 * 邮箱验证成功时赠送：1 个额度 + 核心模块，均为 99 年。
 * 调用方须在「验证邮箱」的同一事务里调用；(user_id, source, source_ref) 唯一键保证重复调用不会重复赠送。
 */
export async function grantSignupEntitlements(db: MysqlDatabase, userId: string, at: number): Promise<void> {
  const expiresAt = at + KE_PERMANENT_MS;
  await db.run(
    `INSERT INTO ke_entitlements (user_id, resource, quantity, starts_at, expires_at, source, source_ref, created_at)
     VALUES (?, ?, 1, ?, ?, 'signup', 'email-verified:slots', ?), (?, ?, 1, ?, ?, 'signup', 'email-verified:module:core', ?)
     ON DUPLICATE KEY UPDATE id = id`,
    [userId, KE_RESOURCE_SLOTS, at, expiresAt, at, userId, `${KE_MODULE_PREFIX}${KE_CORE_MODULE}`, at, expiresAt, at],
  );
}

/** 托管资格用的权益视图：在 slots 总额之外，给出离线挂机功能的最晚到期时间。 */
export interface HostingEntitlementView extends HostingEntitlement {
  /** 有效的离线挂机权益中最晚的到期时间（毫秒）；用于托管 license 封顶。 */
  hostingExpiresAt: number | null;
}

export interface HostingEntitlementRow {
  resource: string;
  total: number;
  maxExpiresAt: number;
}

const HOSTING_RESOURCE = `${KE_MODULE_PREFIX}${KE_HOSTING_MODULE}`;

/** 纯函数：把按 resource 分组求和的结果折算成托管资格视图。 */
export function foldHostingEntitlement(rows: readonly HostingEntitlementRow[]): HostingEntitlementView {
  let slots = 0;
  let hostingTotal = 0;
  let hostingExpiresAt: number | null = null;
  let hasCore = false;
  for (const row of rows) {
    if (row.resource === KE_RESOURCE_SLOTS) {
      slots += row.total;
    } else if (row.resource === HOSTING_RESOURCE) {
      hostingTotal += row.total;
      if (row.total > 0) hostingExpiresAt = Math.max(hostingExpiresAt ?? 0, row.maxExpiresAt);
    } else if (row.resource === `${KE_MODULE_PREFIX}${KE_CORE_MODULE}` && row.total > 0) {
      hasCore = true;
    }
  }
  const hasHosting = hostingTotal > 0;
  return { slots: Math.max(0, slots), hasHosting, hasCore, hostingExpiresAt: hasHosting ? hostingExpiresAt : null };
}

export async function queryHostingEntitlement(db: Pick<MysqlDatabase, 'all'>, userId: number | string, now: number): Promise<HostingEntitlementView> {
  const rows = await db.all<MysqlRow>(
    `SELECT resource, SUM(quantity) AS total, MAX(expires_at) AS max_expires
     FROM ke_entitlements
     WHERE user_id = ? AND starts_at <= ? AND expires_at > ? AND revoked_at IS NULL
       AND resource IN ('slots', 'module:core', 'module:hosting')
     GROUP BY resource`,
    [userId, now, now],
  );
  return foldHostingEntitlement(rows.map((row) => ({
    resource: String(row.resource),
    total: Number(row.total),
    maxExpiresAt: Number(row.max_expires),
  })));
}

/** 一次查询同时给出授权权益与托管资格（口径与上面两个查询相同），供心跳这类两者都要用的高频路径使用。 */
export async function queryEntitlementViews(
  db: Pick<MysqlDatabase, 'all'>,
  userId: number | string,
  now: number,
): Promise<{ entitlements: KeEntitlements; hosting: HostingEntitlementView }> {
  const rows = (await db.all<MysqlRow>(
    'SELECT resource, SUM(quantity) AS total, MAX(expires_at) AS max_expires FROM ke_entitlements WHERE user_id = ? AND starts_at <= ? AND expires_at > ? AND revoked_at IS NULL GROUP BY resource',
    [userId, now, now],
  )).map((row) => ({ resource: String(row.resource), total: Number(row.total), maxExpiresAt: Number(row.max_expires) }));
  return { entitlements: foldEntitlements(rows), hosting: foldHostingEntitlement(rows) };
}

/** 批量版 queryHostingEntitlement：没有任何有效流水的用户不在结果里。 */
export async function queryHostingEntitlements(
  db: Pick<MysqlDatabase, 'all'>,
  userIds: readonly number[],
  now: number,
): Promise<Map<number, HostingEntitlementView>> {
  const rows = await db.all<MysqlRow>(
    `SELECT user_id, resource, SUM(quantity) AS total, MAX(expires_at) AS max_expires
     FROM ke_entitlements
     WHERE user_id IN (${userIds.map(() => '?').join(', ')}) AND starts_at <= ? AND expires_at > ? AND revoked_at IS NULL
       AND resource IN ('slots', 'module:core', 'module:hosting')
     GROUP BY user_id, resource`,
    [...userIds, now, now],
  );
  const byUser = new Map<number, HostingEntitlementRow[]>();
  for (const row of rows) {
    const userId = Number(row.user_id);
    const list = byUser.get(userId) ?? [];
    list.push({ resource: String(row.resource), total: Number(row.total), maxExpiresAt: Number(row.max_expires) });
    byUser.set(userId, list);
  }
  return new Map([...byUser].map(([userId, list]) => [userId, foldHostingEntitlement(list)]));
}
