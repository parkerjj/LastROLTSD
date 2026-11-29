import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { digestToken } from '../../apps/worker/src/auth/crypto';
import type { MysqlDatabase } from '../../apps/worker/src/db/mysql-client';
import type { AppEnv } from '../../apps/worker/src/env';
import { registerKeRoutes } from '../../apps/worker/src/ke/router';
import { KE_BINDING_EXCLUSIVE_MS } from '../../apps/worker/src/ke/types';
import { withAuthTestDatabase } from '../helpers/auth-mysql';

const enabled = Boolean(process.env.MYSQL_TEST_URL) || process.env.REQUIRE_AUTH_MYSQL_TESTS === '1';
const SITE = 'https://lastro.example';
const REQUESTS = '/api/v1/ke/character-transfer-requests';
const BIND = '/api/v1/ke/instances/bind';
const NOW = 1_800_000_000_000;
const CHARACTER = { aid: 1000001, cid: 2000002, nid: 5 };

async function setup(database: MysqlDatabase) {
  let now = NOW;
  const env = {
    ENVIRONMENT: 'test', BUILD_VERSION: 'test', MAX_BODY_BYTES: 524288,
    MYSQL_URL: 'mysql://test:local@127.0.0.1/lastroweb_test',
    AUTH_ENABLED: 'true', AUTH_SITE_URL: SITE,
    AUTH_PASSWORD_SECRET: randomBytes(32).toString('base64'), AUTH_CSRF_SECRET: randomBytes(32).toString('base64'),
    AUTH_RATE_SECRET: randomBytes(32).toString('base64'), AUTH_MAIL_PAYLOAD_SECRET: randomBytes(32).toString('base64'),
    KE_LICENSE_PRIVATE_KEY_v1: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    KE_CORE_KEY: randomBytes(32).toString('base64'),
  } as AppEnv;
  const app = new Hono();
  registerKeRoutes(app, env, database, { now: () => now, fetch: globalThis.fetch });
  async function account(name: string, displayName: string, explicitId?: string) {
    const email = `${name}@example.test`;
    const { insertId } = await database.run(
      `INSERT INTO auth_users (id, email, email_normalized, display_name, status, email_verified_at, created_at, updated_at)
       VALUES (CAST(? AS UNSIGNED), ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
      [explicitId ?? null, email, email, displayName, NOW, NOW, NOW],
    );
    const id = explicitId ?? insertId;
    const expires = NOW + KE_BINDING_EXCLUSIVE_MS * 3;
    const session = randomBytes(32).toString('base64url');
    const opaque = randomBytes(32).toString('base64url');
    await database.run(
      `INSERT INTO auth_sessions (token_digest, user_id, credential_version, auth_version, created_at, last_seen_at, expires_at)
       VALUES (?, CAST(? AS UNSIGNED), 1, 1, ?, ?, ?)`,
      [await digestToken(session), id, NOW, NOW, expires],
    );
    await database.run(
      `INSERT INTO ke_tokens (token_digest, user_id, credential_version, auth_version, created_at, last_used_at, expires_at)
       VALUES (?, CAST(? AS UNSIGNED), 1, 1, ?, ?, ?)`,
      [await digestToken(opaque), id, NOW, NOW, expires],
    );
    const cookie = `__Host-ltsd-session=${session}`;
    const authorization = `Bearer ke1_${opaque}`;
    return {
      id,
      bind: (character = CHARACTER) => post(BIND, { authorization }, {
        ...character, char_name: '雾林巡守', instance_id: `11111111-1111-4111-8111-${String(id).padStart(12, '0')}`,
      }),
      request: (body: Record<string, unknown> = CHARACTER) => post(REQUESTS, { authorization }, body),
      list: () => app.request(REQUESTS, { headers: { cookie } }),
      decide: (requestId: number, approve: boolean, origin = SITE) => post(`${REQUESTS}/${requestId}/decision`, { cookie, origin }, { approve }),
    };
  }
  function post(path: string, headers: Record<string, string>, body: unknown) {
    return app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  }
  const owner = await account('owner', '南门守望');
  const target = await account('target', '海风商行');
  const other = await account('other', '远山旅人');
  return { owner, target, other, account, advance: (ms: number) => { now += ms; } };
}

async function body(response: Response, status = 200) {
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json();
}

async function bindingConflict(response: Response, transferStatus: string, availableAt: number) {
  const result = await body(response, 409);
  expect(result.error.code).toBe('KE_CHARACTER_BOUND');
  expect(JSON.parse(result.error.action)).toEqual({
    bound_at: availableAt - KE_BINDING_EXCLUSIVE_MS,
    transfer_status: transferStatus,
    transfer_available_at: availableAt,
  });
}

describe.skipIf(!enabled)('KE 角色自助换绑 × MySQL HTTP', () => {
  it('旧 bind 永远不转移归属，满 30 天后仅由原账号批准并重计期限', async () => {
    await withAuthTestDatabase(async ({ database }) => {
      const { owner, target, other, advance } = await setup(database);
      expect((await owner.bind()).status).toBe(200);
      const eligibleAt = NOW + KE_BINDING_EXCLUSIVE_MS;
      await bindingConflict(await target.bind(), 'locked', eligibleAt);
      expect((await body(await target.request(), 409)).error.code).toBe('KE_TRANSFER_LOCKED');
      advance(KE_BINDING_EXCLUSIVE_MS);
      await bindingConflict(await target.bind(), 'available', eligibleAt);
      await bindingConflict(await target.bind(), 'available', eligibleAt);
      expect(await body(await owner.list())).toEqual({ requests: [] });

      const submissions = await Promise.all([target.request({ ...CHARACTER, target_user_id: other.id }), target.request()]);
      const pending = await body(submissions[0]!);
      expect(pending).toEqual({ id: expect.any(Number), status: 'pending' });
      expect(await body(submissions[1]!)).toEqual(pending);
      await bindingConflict(await target.bind(), 'pending', eligibleAt);
      await bindingConflict(await other.bind(), 'available', eligibleAt);
      expect(await body(await owner.list())).toEqual({ requests: [{
        ...CHARACTER, id: pending.id, created_at: eligibleAt, char_name: '雾林巡守',
        target_user: { id: String(target.id), display_name: '海风商行' },
      }] });
      expect(await body(await target.list())).toEqual({ requests: [] });
      expect((await target.decide(pending.id, true)).status).toBe(404);
      expect((await owner.decide(pending.id, true, 'https://other.example')).status).toBe(403);

      expect((await owner.decide(pending.id, false)).status).toBe(204);
      expect((await owner.decide(pending.id, false)).status).toBe(204);
      expect(await body(await owner.list())).toEqual({ requests: [] });
      await bindingConflict(await target.bind(), 'available', eligibleAt);
      const retry = await body(await target.request());
      expect(retry.id).not.toBe(pending.id);
      expect((await owner.decide(pending.id, true)).status).toBe(409);

      const hostedInstance = '22222222-2222-4222-8222-222222222222';
      const { insertId: credential } = await database.run(
        `INSERT INTO ke_hosted_credentials (user_id, aid, cid, nid, char_name, game_account, game_password_enc, key_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, '雾林巡守', 'fixture', ?, 1, ?, ?)`,
        [owner.id, CHARACTER.aid, CHARACTER.cid, CHARACTER.nid, Uint8Array.of(1), NOW, NOW],
      );
      await database.run(
        `INSERT INTO ke_hosted_instances (instance_id, user_id, credential_id, aid, cid, nid, desired, phase, active_char_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'running', 'queued', ?, ?, ?)`,
        [hostedInstance, owner.id, credential, CHARACTER.aid, CHARACTER.cid, CHARACTER.nid, `${CHARACTER.nid}:${CHARACTER.aid}:${CHARACTER.cid}`, NOW, NOW],
      );
      await database.run(
        "INSERT INTO ke_instances (instance_id, user_id, aid, cid, nid, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, ?)",
        [hostedInstance, owner.id, CHARACTER.aid, CHARACTER.cid, CHARACTER.nid, NOW, NOW],
      );
      await database.run(
        `INSERT INTO ke_hosted_tokens (token_digest, instance_id, user_id, epoch, launch_seq, credential_version, auth_version, created_at, expires_at)
         VALUES (?, ?, ?, 1, 1, 1, 1, ?, ?)`,
        [randomBytes(32), hostedInstance, owner.id, eligibleAt, eligibleAt + 60_000],
      );
      expect((await owner.decide(retry.id, true)).status).toBe(204);
      expect((await owner.decide(retry.id, true)).status).toBe(204);
      expect(await database.first('SELECT desired, active_char_key FROM ke_hosted_instances WHERE instance_id = ?', [hostedInstance]))
        .toEqual({ desired: 'stopped', active_char_key: null });
      expect(await database.first('SELECT state FROM ke_instances WHERE instance_id = ?', [hostedInstance])).toEqual({ state: 'STOPPED' });
      const revoked = await database.first('SELECT revoked_at FROM ke_hosted_tokens WHERE instance_id = ?', [hostedInstance]);
      expect(Number(revoked?.revoked_at)).toBe(eligibleAt);
      expect(await body(await owner.list())).toEqual({ requests: [] });
      expect((await target.bind()).status).toBe(200);
      await bindingConflict(await owner.bind(), 'locked', eligibleAt + KE_BINDING_EXCLUSIVE_MS);
    });
  }, 120_000);

  it('并发首绑和竞争审批各只有一个成功，后台改归属后旧审批失效', async () => {
    await withAuthTestDatabase(async ({ database }) => {
      const { owner, target, other, advance } = await setup(database);
      const first = await Promise.all([owner.bind(), target.bind()]);
      expect(first.map(response => response.status).sort()).toEqual([200, 409]);
      const original = first[0]?.ok ? owner : target;
      const borrower = first[0]?.ok ? target : owner;
      advance(KE_BINDING_EXCLUSIVE_MS);
      const forBorrower = await body(await borrower.request());
      const forOther = await body(await other.request());
      const competing = await Promise.all([original.decide(forBorrower.id, true), original.decide(forOther.id, true)]);
      expect(competing.map(response => response.status).sort()).toEqual([204, 409]);
      const newOwner = competing[0]?.ok ? borrower : other;
      expect(await body(await original.list())).toEqual({ requests: [] });
      expect((await newOwner.bind()).status).toBe(200);

      advance(KE_BINDING_EXCLUSIVE_MS);
      const outdated = await body(await original.request());
      // 模拟管理员在用户确认页打开时改变角色绑定。
      await database.run('UPDATE ke_characters SET user_id = ?, bound_at = ? WHERE aid = ? AND cid = ? AND nid = ?',
        [original.id, NOW + KE_BINDING_EXCLUSIVE_MS * 2, CHARACTER.aid, CHARACTER.cid, CHARACTER.nid]);
      expect(await body(await newOwner.list())).toEqual({ requests: [] });
      expect((await body(await newOwner.decide(outdated.id, true), 409)).error.code).toBe('KE_TRANSFER_STALE');
      expect((await original.bind()).status).toBe(200);
    });
  }, 120_000);

  it('相邻的 BIGINT 账号 ID 各自只能看到和处理自己的角色申请', async () => {
    await withAuthTestDatabase(async ({ database }) => {
      const { account, target, advance } = await setup(database);
      const source = await account('large-owner', '山川', '9007199254740992');
      const neighbor = await account('large-neighbor', '江海', '9007199254740993');
      await database.run(
        `INSERT INTO ke_characters (aid, cid, nid, user_id, char_name, bound_at, last_seen_at, created_at, updated_at)
         VALUES (?, ?, ?, CAST(? AS UNSIGNED), '雾林巡守', ?, ?, ?, ?)`,
        [CHARACTER.aid, CHARACTER.cid, CHARACTER.nid, source.id, NOW, NOW, NOW, NOW],
      );
      advance(KE_BINDING_EXCLUSIVE_MS);
      const pending = await body(await target.request());
      expect(await body(await neighbor.list())).toEqual({ requests: [] });
      expect((await neighbor.decide(pending.id, true)).status).toBe(404);
      expect((await source.decide(pending.id, true)).status).toBe(204);
      expect((await target.bind()).status).toBe(200);
    });
  }, 120_000);
});
