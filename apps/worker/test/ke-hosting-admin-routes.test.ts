import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { createAdminGuard } from '../src/admin/guard';
import type { AdminAuthServices } from '../src/admin/router';
import { AdminFailure } from '../src/admin/types';
import { AuthFailure } from '../src/auth/types';
import { registerHostingAdminRoutes } from '../src/ke/hosted/admin-router';
import { KeFailure } from '../src/ke/types';

const BASE = '/api/v1/admin/ke/hosting';
const ID = '11111111-1111-4111-8111-111111111111';
const AGENT = 'agt_0000000000000000000000a1';
const OTHER = 'agt_0000000000000000000000b2';

const READS = [['GET', ''], ['GET', `/instances/${ID}`]] as const;
const WRITES = [
  ['POST', `/instances/${ID}/start`, undefined], ['POST', `/instances/${ID}/stop`, undefined], ['POST', `/instances/${ID}/sync-config`, undefined],
  ['POST', `/instances/${ID}/enable`, undefined], ['POST', `/instances/${ID}/disable`, { reason: '违规' }], ['POST', `/instances/${ID}/move`, { agent_id: OTHER }],
  ['POST', `/instances/${ID}/reveal-account`, undefined], ['PATCH', `/agents/${AGENT}`, { accepting: false }], ['POST', `/agents/${AGENT}/drain`, undefined],
] as const;

function setup(options: { signedIn?: boolean; admin?: boolean; csrfOk?: boolean; error?: Error; notifyFails?: boolean; configured?: boolean } = {}) {
  const { signedIn = true, admin = true, csrfOk = true, error, notifyFails = false, configured = true } = options;
  const calls: { method: string; args: unknown[] }[] = [];
  const notified: string[][] = [];
  const record = (method: string, result: unknown) => async (...args: unknown[]) => {
    calls.push({ method, args });
    if (error) throw error;
    return result;
  };
  const auth = {
    authenticate: async () => {
      if (!signedIn) throw new AuthFailure('AUTH_UNAUTHENTICATED', 401, '请先登录');
      return { userId: '1' };
    },
    assertSession: async () => { if (!csrfOk) throw new AuthFailure('AUTH_CSRF_INVALID', 403, '请求来源校验失败'); },
  } as unknown as AdminAuthServices;
  const guard = createAdminGuard({ assertAdmin: async () => { if (!admin) throw new AdminFailure('ADMIN_NOT_FOUND', 404, 'Not found'); } }, auth);
  const notify = { notify: [AGENT] };
  const app = new Hono();
  registerHostingAdminRoutes(app, guard, configured ? {
    actions: {
      start: record('start', notify), stop: record('stop', notify), syncConfig: record('syncConfig', notify), disable: record('disable', notify),
      enable: record('enable', undefined), move: record('move', notify), revealAccount: record('revealAccount', { game_account: 'player54' }),
      updateAgent: record('updateAgent', undefined), drain: record('drain', { moved: 3, notify: [AGENT] }),
    } as never,
    reads: { overview: record('overview', { agents: [] }), detail: record('detail', { instance: { id: ID } }) } as never,
    notify: async (ids) => { notified.push([...ids]); if (notifyFails) throw new Error('push failed'); },
  } : null);
  const send = (method: string, path: string, body?: unknown) => app.request(BASE + path, {
    method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  return { send, calls, notified };
}

describe('托管管理接口 · 门禁', () => {
  it.each([...READS, ...WRITES])('%s %s：未登录 401，普通用户 404，都不执行操作', async (method, path, body?: unknown) => {
    const anonymous = setup({ signedIn: false });
    expect((await anonymous.send(method, path, body)).status).toBe(401);
    const normal = setup({ admin: false, csrfOk: false });
    expect((await normal.send(method, path, body)).status).toBe(404);
    expect([...anonymous.calls, ...normal.calls]).toEqual([]);
  });

  it.each(WRITES)('%s %s：CSRF 校验失败时 403，不执行操作', async (method, path, body) => {
    const { send, calls } = setup({ csrfOk: false });
    expect((await send(method, path, body)).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('账号服务未配置时返回 503', async () => {
    expect((await setup({ configured: false }).send('GET', '')).status).toBe(503);
  });
});

describe('托管管理接口 · 行为', () => {
  const actor = { id: 1, requestId: expect.any(String) };

  it('读接口返回数据，且不缓存', async () => {
    const { send, calls } = setup();
    const list = await send('GET', '');
    expect(list.status).toBe(200);
    expect(list.headers.get('cache-control')).toBe('no-store');
    expect(await list.json()).toEqual({ agents: [] });
    expect(await (await send('GET', `/instances/${ID}`)).json()).toEqual({ instance: { id: ID } });
    expect(calls.at(-1)).toEqual({ method: 'detail', args: [ID] });
  });

  it.each([
    [`/instances/${ID}/start`, undefined, 'start', [actor, ID]],
    [`/instances/${ID}/stop`, undefined, 'stop', [actor, ID]],
    [`/instances/${ID}/sync-config`, undefined, 'syncConfig', [actor, ID]],
    [`/instances/${ID}/disable`, { reason: '违规' }, 'disable', [actor, ID, '违规']],
    [`/instances/${ID}/move`, { agent_id: OTHER }, 'move', [actor, ID, OTHER]],
  ])('POST %s：执行后推送给相关服务器，返回 204；推送失败不影响结果', async (path, body, method, args) => {
    for (const notifyFails of [false, true]) {
      const { send, calls, notified } = setup({ notifyFails });
      const response = await send('POST', path, body);
      expect(response.status).toBe(204);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(calls).toEqual([{ method, args }]);
      expect(notified).toEqual([[AGENT]]);
    }
  });

  it('解除停用、改设置返回 204；清空返回数量；查看账号返回全文', async () => {
    const { send, calls, notified } = setup();
    expect((await send('POST', `/instances/${ID}/enable`)).status).toBe(204);
    expect((await send('PATCH', `/agents/${AGENT}`, { accepting: true, max_instances: 40 })).status).toBe(204);
    expect(calls.at(-1)).toEqual({ method: 'updateAgent', args: [actor, AGENT, { accepting: true, maxInstances: 40 }] });
    expect(notified).toEqual([]);
    expect(await (await send('POST', `/agents/${AGENT}/drain`)).json()).toEqual({ moved: 3 });
    expect(notified).toEqual([[AGENT]]);
    const reveal = await send('POST', `/instances/${ID}/reveal-account`);
    expect(await reveal.json()).toEqual({ game_account: 'player54' });
    expect(reveal.headers.get('cache-control')).toBe('no-store');
  });

  it('业务拒绝按原状态码与文案返回；内部错误不外泄细节', async () => {
    const conflict = await setup({ error: new KeFailure('KE_HOSTED_CONFLICT', 409, '目标服务器已没有空位，请换一台') }).send('POST', `/instances/${ID}/move`, { agent_id: OTHER });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { code: 'KE_HOSTED_CONFLICT', message: '目标服务器已没有空位，请换一台' } });
    const internal = await setup({ error: new Error('SELECT secret') }).send('GET', '');
    expect(internal.status).toBe(500);
    expect(await internal.text()).not.toContain('secret');
  });

  it.each([
    ['GET', '/instances/abc', undefined], ['POST', '/instances/abc/start', undefined], ['POST', '/agents/vps-1/drain', undefined], ['PATCH', '/agents/vps-1', { accepting: true }],
    ['POST', `/instances/${ID}/disable`, {}], ['POST', `/instances/${ID}/disable`, { reason: 1 }], ['POST', `/instances/${ID}/disable`, { reason: 'x', extra: 1 }],
    ['POST', `/instances/${ID}/move`, {}], ['POST', `/instances/${ID}/move`, { agent_id: 'vps-2' }],
    ['PATCH', `/agents/${AGENT}`, { max_instances: '40' }], ['PATCH', `/agents/${AGENT}`, { accepting: 1 }], ['PATCH', `/agents/${AGENT}`, { status: 'down' }],
  ])('%s %s %o：格式不对时 400，不执行操作', async (method, path, body) => {
    const { send, calls } = setup();
    expect((await send(method, path, body)).status).toBe(400);
    expect(calls).toEqual([]);
  });
});
