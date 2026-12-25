import type { Hono } from 'hono';
import { adminUnavailable, type AdminGuard } from '../../admin/guard';
import { readAuthJson } from '../../auth/body';
import { logRequestError } from '../../middleware/errors';
import { KeFailure } from '../types';
import type { HostingAdminReads } from './admin-repository';
import type { AdminActor, HostingAdminActions } from './admin-service';

const BASE = '/api/v1/admin/ke/hosting';
const BODY_LIMIT_BYTES = 4 * 1024;
const NO_STORE = { 'cache-control': 'no-store' } as const;

export interface HostingAdminDeps {
  actions: HostingAdminActions;
  reads: HostingAdminReads;
  /** 即时推送：未启用时为空实现；失败只记录，最多约 1 分钟后由租约生效。 */
  notify(agentIds: readonly string[]): Promise<void>;
}

function badRequest(): KeFailure {
  return new KeFailure('KE_BAD_REQUEST', 400, '请求字段无效');
}

function instanceParam(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) throw badRequest();
  return value.toLowerCase();
}

function agentParam(value: unknown): string {
  if (typeof value !== 'string' || !/^agt_[0-9a-f]{24}$/u.test(value)) throw badRequest();
  return value;
}

async function body(request: Request, keys: readonly string[]): Promise<Record<string, unknown>> {
  const parsed = await readAuthJson(request, BODY_LIMIT_BYTES);
  if (Object.keys(parsed).some((key) => !keys.includes(key))) throw badRequest();
  return parsed;
}

/** 托管管理接口（/api/v1/admin/ke/hosting）。deps 为 null（账号服务未配置）时，确认是管理员之后返回 503。 */
export function registerHostingAdminRoutes(app: Hono<any>, guard: AdminGuard, deps: HostingAdminDeps | null): void {
  const reply = (data: unknown): Response => new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json; charset=utf-8', ...NO_STORE } });
  const done = (): Response => new Response(null, { status: 204, headers: NO_STORE });

  const read = (path: string, work: (deps: HostingAdminDeps, c: any) => Promise<unknown>): void => {
    app.get(BASE + path, (c) => guard(c.req.raw, false, async (_actor, id) => (deps ? reply(await work(deps, c)) : adminUnavailable(id))));
  };
  const write = (method: 'post' | 'patch', path: string, work: (deps: HostingAdminDeps, actor: AdminActor, c: any) => Promise<Response>): void => {
    app[method](BASE + path, (c) => guard(c.req.raw, true, async (actor, id) => (
      deps ? work(deps, { id: actor.id, requestId: id }, c) : adminUnavailable(id)
    )));
  };
  const push = async (request: Request, ids: readonly string[]): Promise<void> => {
    if (!deps || ids.length === 0) return;
    try {
      await deps.notify(ids);
    } catch (error) {
      logRequestError('lastroweb.hosted_notify_failed', error, request, { agent_count: ids.length });
    }
  };

  read('', ({ reads }) => reads.overview());
  read('/instances/:id', ({ reads }, c) => reads.detail(instanceParam(c.req.param('id'))));

  for (const [path, action] of [['start', 'start'], ['stop', 'stop'], ['sync-config', 'syncConfig']] as const) {
    write('post', `/instances/:id/${path}`, async ({ actions }, actor, c) => {
      await push(c.req.raw, (await actions[action](actor, instanceParam(c.req.param('id')))).notify);
      return done();
    });
  }

  write('post', '/instances/:id/disable', async ({ actions }, actor, c) => {
    const id = instanceParam(c.req.param('id'));
    const { reason } = await body(c.req.raw, ['reason']);
    if (typeof reason !== 'string') throw badRequest();
    await push(c.req.raw, (await actions.disable(actor, id, reason)).notify);
    return done();
  });

  write('post', '/instances/:id/enable', async ({ actions }, actor, c) => {
    await actions.enable(actor, instanceParam(c.req.param('id')));
    return done();
  });

  write('post', '/instances/:id/move', async ({ actions }, actor, c) => {
    const id = instanceParam(c.req.param('id'));
    const target = agentParam((await body(c.req.raw, ['agent_id'])).agent_id);
    await push(c.req.raw, (await actions.move(actor, id, target)).notify);
    return done();
  });

  write('post', '/instances/:id/reveal-account', async ({ actions }, actor, c) => reply(await actions.revealAccount(actor, instanceParam(c.req.param('id')))));

  write('patch', '/agents/:id', async ({ actions }, actor, c) => {
    const id = agentParam(c.req.param('id'));
    const { accepting, max_instances: maxInstances } = await body(c.req.raw, ['accepting', 'max_instances']);
    if ((accepting !== undefined && typeof accepting !== 'boolean') || (maxInstances !== undefined && typeof maxInstances !== 'number')) throw badRequest();
    await actions.updateAgent(actor, id, { ...(accepting === undefined ? {} : { accepting }), ...(maxInstances === undefined ? {} : { maxInstances }) });
    return done();
  });

  write('post', '/agents/:id/drain', async ({ actions }, actor, c) => {
    const { moved, notify } = await actions.drain(actor, agentParam(c.req.param('id')));
    await push(c.req.raw, notify);
    return reply({ moved });
  });
}
