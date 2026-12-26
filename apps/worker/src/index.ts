// 每个请求都会重建应用：quick 预设的线性路由注册最快，默认的正则路由要先编译全部路由。
import { Hono } from 'hono/quick';
import { COMMERCE_STRIPE_API_VERSION, commerceConfigIssueFields, resolveAppEnv, resolveCommerceConfig, type AppEnv } from './env';
import { healthPayload } from './routes/health';
import type { MysqlDatabase } from './db/mysql-client';
import { createWorkerDatabase, hasMysqlConnection } from './db/mysql-connection';
import { createMysqlRepository } from './db/mysql-repository';
import { registerUploadRoute, uploadResponse } from './routes/upload';
import { registerSearchRoute, searchResponse } from './routes/search';
import { registerOptionsRoute } from './routes/options';
import { registerHistoryRoute } from './routes/history';
import { registerStatusRoute } from './routes/status';
import { createListingStateService } from './services/state-transition';
import { registerAdminRoutes } from './routes/admin';
import { runRetention } from './services/retention';
import { runMarketRetention } from './db/market-retention';
import { MARKET_RETENTION_MS } from './domain/retention';
import { logError, logInfo, type LogContext } from './observability';
import { registerAssetRoute } from './routes/assets';
import { withSearchCache } from './middleware/search-cache';
import { registerCorsMiddleware, withCorsHeaders, withPublicApiCors } from './middleware/cors';
import { jsonError, logRequestError, recordRequestOutcome, requestId, withRequestId } from './middleware/errors';
import { createGuestbookRepository } from './db/guestbook-repository';
import { registerGuestbookRoutes } from './routes/guestbook';
import { createUploadHandler } from './services/upload-handler';
import { createSnapshotRepository } from './db/snapshot-repository';
import { consumeSnapshotBatch, processSnapshotWakeup, type SnapshotQueueMessage } from './services/snapshot-dispatcher';
import { registerLastroAccountRoute } from './routes/lastro-accounts';
import { registerMakingCookieRoute } from './routes/making-cookie';
import { registerPresenceRoute } from './routes/presence';
import { registerIwaRoutes } from './routes/iwa';
import { registerNativeRoutes } from './routes/native';
import { registerSponsorRoutes } from './routes/sponsors';
import { authEnvResolutionFailureResponse, registerAuthRoutes } from './auth/router';
import { registerKeRoutes } from './ke/router';
import { registerAppConfigRoutes } from './app-config/router';
import { readAppFlag, writeAppFlag } from './app-config/repository';
import { createAppFlagsAdmin } from './app-config/admin-service';
import { queryEntitlements } from './ke/entitlements';
import { registerKeBuildRoutes } from './ke/build-register-router';
import { registerKeDownloadRoutes } from './routes/ke-download';
import { createActivityRecorder, NOOP_ACTIVITY_RECORDER } from './activity/recorder';
import { createActivityRepository } from './activity/repository';
import { ACTIVITY_RETENTION_MS } from './activity/types';
import { createKeRepository } from './ke/repository';
import { runHostedTick } from './ke/hosted/cron';
import { notifyAgents } from './ke/hosted/agent-hub';
import { createHostingAdminReads } from './ke/hosted/admin-repository';
import { registerHostingAdminRoutes, type HostingAdminDeps } from './ke/hosted/admin-router';
import { createHostingAdminActions } from './ke/hosted/admin-service';
import { createHostedRepository } from './ke/hosted/repository';
import { createHostedService } from './ke/hosted/service';
import { resolveKeConfig } from './ke/config';
import { createDeathRepository } from './ke/death/repository';

// Durable Object 类必须从入口模块导出，Wrangler 才能找到（绑定未启用时它不会被实例化）。
export { AgentHub } from './ke/hosted/agent-hub';
import { mailRepositoryOptions, resolveAuthConfig } from './auth/config';
import { createAuthRepository } from './auth/repository';
import { createSessionService } from './auth/session-service';
import { assertCsrf } from './auth/csrf';
import type { GuestbookAuthServices } from './routes/guestbook';
import { runAuthJobTick } from './auth/jobs';
import { consumeMailWakeBatch, createMailWake, isMailWakeMessage } from './auth/mail-wake';
import { mysqlErrorContext } from './db/mysql-error-context';
import { createAdminRepository } from './admin/repository';
import { createAdminGuard } from './admin/guard';
import { registerAdminAccountRoutes, type AdminAuthServices } from './admin/router';
import { createAdminService } from './admin/service';
import { createTransferRepository } from './admin/transfer-repository';
import { createTransferService } from './admin/transfer-service';
import { createActionService } from './auth/action-service';
import { runCommerceCronTick } from './commerce/jobs';
import { reconcilePaidOrder } from './commerce/fulfillment';
import { renderCommerceHtml } from './commerce/page';
import { registerCommerceOrderRoute, registerCommerceQuoteRoute, registerCommerceWebhookRoute } from './commerce/router';
import { createStripeClient } from './commerce/stripe-client';
import { createQuoteRepository } from './commerce/quote-repository';
import { createOrderRepository } from './commerce/orders';
import { createCommerceRepository } from './commerce/repository';
import { ensureCommerceCustomer } from './commerce/customers';
import { previewPromotion } from './commerce/promotion-preview';
import { verifyStripeAccount, verifyStripeAccountForQuote } from './commerce/preflight';
import { measureQuoteStage, type CommerceSetupDiagnostic } from './commerce/diagnostics';

export type WorkerBindings = AppEnv;
export type WorkerVariables = { requestId: string };

function matchedRoute(request: { routePath: string; path: string }): string {
  return request.routePath === '*' || request.routePath === '/*' ? request.path : request.routePath;
}

function failureResponse(request: Request, status: 404 | 500): Response {
  const path = new URL(request.url).pathname;
  const id = requestId(request);
  const code = status === 404 ? 'not_found' : 'internal_error';
  const reading = request.method === 'GET' || request.method === 'HEAD';
  const operation = path === '/api/v1/status' ? '读取市场更新状态'
    : path === '/api/v1/options' ? '加载物品词条筛选项'
    : path === '/api/v1/items' ? '查询物品'
    : path.startsWith('/api/v1/market/') ? '查询市场数据'
    : path.startsWith('/api/v1/commerce/quotes') ? '生成购买报价'
    : path.startsWith('/api/v1/commerce/orders') ? (reading ? '读取购买记录' : '确认订单')
    : path.startsWith('/api/v1/ke/') ? '完成这次 KoreEngine 操作'
    : path.startsWith('/api/v1/admin/') ? '完成这次管理操作'
    : reading ? '读取所需内容' : '处理这次提交';
  const message = status === 404 ? '找不到所请求的内容，链接可能已失效。请从原页面重新打开。'
    : reading ? `暂时无法${operation}。请刷新页面后重试。`
    : `暂时无法${operation}。请刷新页面确认当前状态，再决定是否重试。`;
  if (!path.startsWith('/api/') && request.headers.get('accept')?.includes('text/html')) {
    const title = status === 404 ? '找不到页面' : '页面加载失败';
    const body = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · LTSD</title><main><h1>${title}</h1><p>${message}</p><p><a href="/">返回 LTSD 首页</a></p><p>请求编号 ${id}</p></main></html>`;
    return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-request-id': id } });
  }
  return jsonError(code, message, status, id, { retryable: status === 500 && reading });
}

export function createApp(env: AppEnv, injectedDatabase?: MysqlDatabase, context?: Pick<ExecutionContext, 'waitUntil'>): Hono<{ Bindings: WorkerBindings; Variables: WorkerVariables }> {
  const app = new Hono<{ Bindings: WorkerBindings; Variables: WorkerVariables }>();
  const database = injectedDatabase ?? createWorkerDatabase(env);
  const wakeMail = createMailWake(env.MAIL_QUEUE, context ? (promise) => context.waitUntil(promise) : undefined);
  registerCorsMiddleware(app);
  app.onError((error, c) => {
    logRequestError('lastroweb.unhandled_request_failure', error, c.req.raw, { route: matchedRoute(c.req), status: 500 });
    return failureResponse(c.req.raw, 500);
  });
  app.notFound((c) => failureResponse(c.req.raw, 404));
  app.use('*', async (c, next) => {
    const started = Date.now();
    const id = requestId(c.req.raw);
    c.set('requestId', id);
    c.header('x-request-id', id);
    await next();
    const response = c.res;
    recordRequestOutcome(c.req.raw, response, started, matchedRoute(c.req));
    const withId = withRequestId(response, id);
    if (withId !== response) c.res = withId;
  });

  app.get('/api/health', async (c) => c.json(await healthPayload(env, database, c.req.raw), 200, { 'cache-control': 'no-store' }));
  app.get('/ke/buy', async (c) => renderCommerceHtml(c.req.raw, env, database));
  registerAssetRoute(app);
  registerLastroAccountRoute(app);
  registerMakingCookieRoute(app);
  registerPresenceRoute(app);
  registerIwaRoutes(app, env);
  registerNativeRoutes(app);
  registerSponsorRoutes(app, env);
  const activity = database ? createActivityRecorder(createActivityRepository(database), env.ENVIRONMENT, Date.now, env.LTSD_PROXY_SHARED_SECRET, env.LTSD_PROXY_GEO_ENABLED === 'true') : NOOP_ACTIVITY_RECORDER;
  registerAuthRoutes(app, env, database, wakeMail ? { now: () => Date.now(), fetch: globalThis.fetch, wakeMail } : undefined, activity);
  registerKeBuildRoutes(app, env, database);
  registerKeRoutes(app, env, database, undefined, activity);
  registerKeDownloadRoutes(app, env);
  if (database) {
    registerAppConfigRoutes(app, env, {
      readFlag: (key) => readAppFlag(database, key),
      writeFlag: (key, enabled, at) => writeAppFlag(database, key, enabled, at),
      auth: guestbookAuthServices(database, env),
      entitlements: (userId, at) => queryEntitlements(database, userId, at),
      now: () => Date.now(),
    });
  }

  let commerceRoutesRegistered = false;
  let commerceSetupDiagnostic: CommerceSetupDiagnostic | undefined;
  if (!database) commerceSetupDiagnostic = { reason: 'database_unavailable' };
  if (database) {
    const repository = createMysqlRepository(database, env.CURSOR_SECRET);
    const guestbookRepository = createGuestbookRepository(database, env.CURSOR_SECRET ?? '');
    registerGuestbookRoutes(app, guestbookRepository, {
      getItemIds: async () => loadCatalogItemIds(env.ASSETS),
      cursorSecret: env.CURSOR_SECRET ?? '',
      rateSecret: env.GUESTBOOK_RATE_SECRET ?? '',
      auth: guestbookAuthServices(database, env),
      activity,
    });
    const adminService = createAdminService(createAdminRepository(database));
    const adminAuth = adminAuthServices(database, env, wakeMail);
    registerHostingAdminRoutes(app, createAdminGuard(adminService, adminAuth), hostingAdminDeps(database, env));
    registerAdminAccountRoutes(
      app,
      adminService,
      adminAuth,
      createTransferService(createTransferRepository(database), createActivityRepository(database)),
      createAppFlagsAdmin(database),
      (days) => createDeathRepository(database).stats(Date.now() - days * 24 * 3600 * 1000),
    );
    registerSearchRoute(app, repository, env.CURSOR_SECRET);
    registerOptionsRoute(app, repository);
    registerHistoryRoute(app, repository, env.CURSOR_SECRET);
    registerStatusRoute(app, repository);
    registerUploadRoute(app, env, repository, createListingStateService(repository), createUploadHandler(database, env));
    registerAdminRoutes(app, env, repository, createSnapshotRepository(database));

    const commerceConfig = resolveCommerceConfig(env);
    if (commerceConfig) {
      const stripe = createStripeClient({
        secretKey: commerceConfig.stripeSecretKey,
        apiVersion: COMMERCE_STRIPE_API_VERSION,
        fetch: globalThis.fetch,
      });
      let commerceAuthConfig: ReturnType<typeof resolveAuthConfig> | null = null;
      let commerceAuthRepository: ReturnType<typeof createAuthRepository> | null = null;
      try {
        const candidate = resolveAuthConfig(env);
        if (candidate.enabled) {
          commerceAuthConfig = candidate;
          commerceAuthRepository = createAuthRepository(database, mailRepositoryOptions(candidate));
        } else {
          commerceSetupDiagnostic = { reason: 'auth_disabled' };
        }
      } catch {
        commerceAuthConfig = null;
        commerceAuthRepository = null;
        commerceSetupDiagnostic = { reason: 'auth_config_unavailable' };
      }
      const commerceRuntime = { now: () => Date.now(), fetch: globalThis.fetch };
      const commerceRepository = createCommerceRepository(database);

      registerCommerceWebhookRoute(app, {
        setup: () => ({
          repository: commerceRepository,
          signingSecret: commerceConfig.webhookSecret,
          stripeAccountId: commerceConfig.stripeAccountId,
          livemode: commerceConfig.livemode,
          now: () => Date.now(),
          resolveRefundOrderIdFromPaymentIntent: async (paymentIntentId) => {
            const value = await stripe.get<unknown>('/payment_intents/' + paymentIntentId);
            if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
            const intent = value as Record<string, unknown>;
            if (intent.id !== paymentIntentId || intent.object !== 'payment_intent' || intent.livemode !== commerceConfig.livemode
              || !intent.metadata || typeof intent.metadata !== 'object' || Array.isArray(intent.metadata)) return null;
            const orderId = (intent.metadata as Record<string, unknown>).ltsd_commerce_order_id;
            return typeof orderId === 'string' && /^\d{1,20}$/u.test(orderId) ? orderId : null;
          },
          reconcileOrder: (orderId, eventType) => reconcilePaidOrder(orderId, {
            repository: commerceRepository,
            stripe,
            stripeAccountId: commerceConfig.stripeAccountId,
            livemode: commerceConfig.livemode,
            now: () => Date.now(),
          }, eventType),
        }),
      });

      registerCommerceQuoteRoute(app, {
        ...(commerceSetupDiagnostic ? { setupUnavailable: commerceSetupDiagnostic } : {}),
        setup: () => {
          if (!commerceAuthConfig?.enabled || !commerceAuthRepository) return null;
          return {
            authConfig: commerceAuthConfig,
            authRepository: commerceAuthRepository,
            runtime: commerceRuntime,
            salesEnabled: commerceConfig.salesEnabled,
            quoteDependencies: {
              repository: createQuoteRepository(database),
              pricingVersion: commerceConfig.pricingVersion,
              now: () => Date.now(),
              productIds: commerceConfig.productIds,
              previewPromotion: async (promotionCode, items, userId, requestContext) => {
                const timing = requestContext?.timing;
                return previewPromotion({
                  promotionCode, items, ...(timing ? { timing } : {}),
                  customerId: async () => {
                    // Verify the Stripe account before any customer creation; the read-only
                    // promotion lookup can run concurrently in previewPromotion.
                    await measureQuoteStage(timing, 'stripe_verify_account', () => verifyStripeAccountForQuote(commerceConfig, stripe));
                    const identity = requestContext?.profile ?? await commerceAuthRepository!.readProfile(userId);
                    if (!identity || identity.id !== userId) throw new Error('commerce customer is unavailable');
                    const customer = await measureQuoteStage(timing, 'stripe_customer', () => ensureCommerceCustomer(userId, identity, {
                      database, stripe,
                      stripeAccountId: commerceConfig.stripeAccountId, livemode: commerceConfig.livemode,
                      now: () => Date.now(),
                    }));
                    return customer.stripeCustomerId;
                  },
                }, stripe);
              },
            },
          };
        },
      });

      registerCommerceOrderRoute(app, {
        ...(commerceSetupDiagnostic ? { setupUnavailable: commerceSetupDiagnostic } : {}),
        setup: () => {
          if (!commerceAuthConfig?.enabled || !commerceAuthRepository) return null;
          return {
            authConfig: commerceAuthConfig,
            authRepository: commerceAuthRepository,
            runtime: commerceRuntime,
            salesEnabled: commerceConfig.salesEnabled,
            orderDependencies: {
              repository: createOrderRepository(database), stripe,
              now: () => Date.now(), pricingVersion: commerceConfig.pricingVersion,
              stripeAccountId: commerceConfig.stripeAccountId, livemode: commerceConfig.livemode,
              paymentMethodConfigurationId: commerceConfig.paymentMethodConfigurationId,
              productIds: commerceConfig.productIds, siteOrigin: commerceConfig.siteOrigin,
              validateStripeConfiguration: () => verifyStripeAccount(commerceConfig, stripe),
              ensureCustomer: async (userId: string) => {
                const identity = await commerceAuthRepository!.readProfile(userId);
                if (!identity) throw new Error('commerce customer is unavailable');
                const customer = await ensureCommerceCustomer(userId, identity, {
                  database, stripe,
                  stripeAccountId: commerceConfig.stripeAccountId, livemode: commerceConfig.livemode,
                  now: () => Date.now(),
                });
                return customer.stripeCustomerId;
              },
            },
          };
        },
      });
      commerceRoutesRegistered = true;
    } else {
      commerceSetupDiagnostic = env.COMMERCE_ENABLED?.toLowerCase() === 'true'
        ? { reason: 'commerce_config_invalid', invalidFields: commerceConfigIssueFields(env) }
        : { reason: 'commerce_not_configured' };
    }
  }

  if (!commerceRoutesRegistered) {
    registerCommerceWebhookRoute(app, { setup: () => null });
    const setupUnavailable = commerceSetupDiagnostic ? { setupUnavailable: commerceSetupDiagnostic } : {};
    registerCommerceQuoteRoute(app, { setup: () => null, ...setupUnavailable });
    registerCommerceOrderRoute(app, { setup: () => null, ...setupUnavailable });
  }

  app.get('*', async (c) => {
    if (env.ASSETS) {
      const response = await env.ASSETS.fetch(c.req.raw);
      if (response.status === 404 && (c.req.path.startsWith('/api/') || c.req.header('accept')?.includes('text/html'))) return c.notFound();
      return response;
    }
    return c.notFound();
  });

  return app;
}

export default {
  async fetch(request: Request, bindings: Record<string, unknown>, context?: Pick<ExecutionContext, 'waitUntil'>): Promise<Response> {
    const started = Date.now();
    const url = new URL(request.url);
    let env: AppEnv;
    try {
      env = resolveAppEnv(bindings);
    } catch (error) {
      logRequestError('lastroweb.worker_config_error', error, request);
      const response = authEnvResolutionFailureResponse(request) ?? failureResponse(request, 500);
      recordRequestOutcome(request, response, started, url.pathname);
      return withPublicApiCors(url.pathname, response);
    }
    if (request.method === 'GET' && url.pathname === '/api/v1/market/search' && hasMysqlConnection(env)) {
      return fetchSearch(request, url, env, context);
    }
    // A Worker socket belongs to the invocation that opened it.
    let database: MysqlDatabase | undefined;
    try {
      database = createWorkerDatabase(env);
      if (request.method === 'POST' && url.pathname === '/api/v1/market/upload' && database) {
        return await fetchUpload(request, env, database);
      }
      return await createApp(env, database, context).fetch(request);
    } catch (error) {
      logRequestError('lastroweb.unhandled_request_failure', error, request, { status: 500 });
      const response = failureResponse(request, 500);
      recordRequestOutcome(request, response, started, url.pathname);
      return withPublicApiCors(url.pathname, response);
    } finally {
      await closeRequestDatabase(database, request);
    }
  },
  queue(batch: { messages: readonly SnapshotQueueMessage[]; queue?: string }, bindings: Record<string, unknown>): Promise<void> {
    return observeJob('queue', { queue: batch.queue, batch_size: batch.messages.length }, () => consumeQueue(batch.messages, bindings));
  },
  scheduled(event: ScheduledEvent, bindings: Record<string, unknown>): Promise<void> {
    return observeJob('scheduled', { cron: event.cron, scheduled_at: event.scheduledTime }, () => runScheduledJob(event, bindings));
  },
};

async function observeJob(kind: 'queue' | 'scheduled', context: LogContext, run: () => Promise<void>): Promise<void> {
  const started = Date.now();
  try {
    await run();
  } catch (error) {
    logError(`lastroweb.${kind}_failed`, error, { ...context, elapsed_ms: Date.now() - started });
    throw error;
  }
  logInfo(`lastroweb.${kind}_completed`, { ...context, elapsed_ms: Date.now() - started });
}

async function consumeQueue(messages: readonly SnapshotQueueMessage[], bindings: Record<string, unknown>): Promise<void> {
  const env = resolveAppEnv(bindings);
  if (messages.length > 0 && messages.every((message) => isMailWakeMessage(message.body))) {
    await consumeMailWakeBatch(messages, env);
    return;
  }
  const database = createWorkerDatabase(env);
  if (!database) throw new Error('MySQL connection is required for snapshot jobs');
  try {
    await consumeSnapshotBatch(messages, env, createSnapshotRepository(database));
  } finally {
    await database.close();
  }
}

async function runScheduledJob(event: ScheduledEvent, bindings: Record<string, unknown>): Promise<void> {
  const env = resolveAppEnv(bindings);
  if (event.cron === '*/2 * * * *') {
    await runAuthCronTick(env);
    return;
  }
  if (event.cron === '* * * * *') {
    // Keep the snapshot wakeup independent, including failures during another job's setup or cleanup.
    await runAuthCronTick(env).catch((error: unknown) => logError('lastroweb.auth_cron_tick_failed', error, { cron: event.cron }));
    await runCommerceCronTick(env).catch((error: unknown) => logError('lastroweb.commerce_cron_tick_failed', error, { cron: event.cron }));
  }
  const database = createWorkerDatabase(env);
  if (!database) return;
  try {
    if (event.cron === '* * * * *') await processSnapshotWakeup(env, createSnapshotRepository(database));
    else if (event.cron === '*/5 * * * *') {
      const now = Date.now();
      try {
        await createSnapshotRepository(database).cleanup(now);
        await createKeRepository(database).cleanup(now);
      } finally {
        await runHostedTick(env, database, () => now);
        try {
          await createActivityRepository(database).cleanup(now - ACTIVITY_RETENTION_MS, 1000);
        } catch (error) {
          logError('lastroweb.activity_cleanup_failed', error, mysqlErrorContext(error));
        }
      }
    } else {
      const now = Date.now();
      const history = await runRetention(now, { chunkSize: 500 }, createMysqlRepository(database));
      const market = await runMarketRetention(now, database);
      logInfo('lastroweb.market_retention', { ...history, ...market, history_cutoff: now - MARKET_RETENTION_MS });
    }
  } finally {
    await database.close();
  }
}

/** One account background tick: send at most one ready mail, otherwise one capped cleanup batch. */
async function runAuthCronTick(env: AppEnv): Promise<void> {
  let config;
  try {
    config = resolveAuthConfig(env);
  } catch (error) {
    // Invalid auth settings stop all mail silently otherwise; the error carries only a fixed public message.
    logError('lastroweb.auth_job_config_unavailable', error);
    return;
  }
  if (!config.enabled) return;

  const database = createWorkerDatabase(env)!;
  try {
    const repository = createAuthRepository(database, mailRepositoryOptions(config));
    const tick = await runAuthJobTick(repository, config, { now: () => Date.now(), fetch: globalThis.fetch });
    if (tick.kind === 'idle' && tick.result === 'mail_unconfigured') {
      logError('lastroweb.auth_job_mail_unconfigured', new Error('neither RESEND_API_KEY nor SEND_EMAIL is configured; queued mail is not being sent'));
    } else if (tick.kind === 'mail' && tick.result !== 'sent') {
      logError('lastroweb.auth_job_mail_not_sent', new Error(`mail tick ended ${tick.result}`), { result: tick.result });
    }
  } catch (error) {
    logError('lastroweb.auth_job_failed', error, mysqlErrorContext(error));
    throw new Error('auth background job failed', { cause: error });
  } finally {
    await database.close();
  }
}

// Upload needs no router or unrelated services. The caller owns this invocation's
// database and closes it after receipt, including on every error path.
export async function fetchUpload(request: Request, env: AppEnv, database: MysqlDatabase): Promise<Response> {
  const started = Date.now();
  const id = requestId(request);
  const repository = createMysqlRepository(database, env.CURSOR_SECRET);
  const response = await uploadResponse(request, env, repository, undefined, createUploadHandler(database, env), id);
  recordRequestOutcome(request, response, started, '/api/v1/market/upload');
  return withCorsHeaders(withRequestId(response, id));
}

const itemIdsCache = new WeakMap<object, Promise<ReadonlySet<number>>>();
let catalogItemIdsFallback: Promise<ReadonlySet<number>> | undefined;

/** 留言板写操作需要登录：复用账号系统会话服务；账号服务未配置时写接口降级为 503 */
function guestbookAuthServices(database: MysqlDatabase, env: AppEnv): GuestbookAuthServices | null {
  try {
    const config = resolveAuthConfig(env);
    if (!config.enabled) return null;
    const repository = createAuthRepository(database, mailRepositoryOptions(config));
    const sessions = createSessionService(repository, config, { now: () => Date.now(), fetch: globalThis.fetch });
    return {
      authenticate: (request) => sessions.authenticate(request),
      assertSession: (request, identity) => assertCsrf(request, config, 'session', identity),
    };
  } catch {
    return null;
  }
}

function adminAuthServices(database: MysqlDatabase, env: AppEnv, wakeMail?: () => void): AdminAuthServices | null {
  try {
    const config = resolveAuthConfig(env);
    if (!config.enabled) return null;
    const repository = createAuthRepository(database, mailRepositoryOptions(config));
    const runtime = { now: () => Date.now(), fetch: globalThis.fetch, ...(wakeMail ? { wakeMail } : {}) };
    const sessions = createSessionService(repository, config, runtime);
    const actions = createActionService(repository, config, runtime);
    return {
      authenticate: (request) => sessions.authenticate(request),
      assertSession: (request, identity) => assertCsrf(request, config, 'session', identity),
      setPassword: (actorId, targetUserId, newPassword, requestId) => actions.adminSetPassword(actorId, targetUserId, newPassword, requestId),
    };
  } catch {
    return null;
  }
}

/** 与托管定时任务相同的配置来源；账号服务未启用或配置有误时返回 null，接口回 503。 */
function hostingAdminDeps(database: MysqlDatabase, env: AppEnv): HostingAdminDeps | null {
  try {
    const authConfig = resolveAuthConfig(env);
    if (!authConfig.enabled) return null;
    const repository = createHostedRepository(database);
    const service = createHostedService(repository, resolveKeConfig(env, authConfig), () => Date.now());
    return {
      actions: createHostingAdminActions(repository, service),
      reads: createHostingAdminReads(database, repository, service),
      notify: (agentIds) => notifyAgents(env.AGENT_HUB, agentIds),
    };
  } catch {
    return null;
  }
}

async function loadCatalogItemIds(assets: AppEnv['ASSETS']): Promise<ReadonlySet<number>> {
  if (!assets || typeof assets !== 'object') {
    catalogItemIdsFallback ??= Promise.resolve(new Set<number>());
    return catalogItemIdsFallback;
  }
  let pending = itemIdsCache.get(assets as object);
  if (!pending) {
    pending = Promise.resolve().then(async () => {
      const response = await assets.fetch('https://lastroweb.invalid/catalog/items.json');
      if (!response.ok) throw new Error('catalog asset unavailable');
      const payload = await response.json() as { items?: Array<{ itemId?: unknown }> };
      if (!Array.isArray(payload.items)) throw new Error('catalog asset invalid');
      return new Set(payload.items.map((item) => Number(item.itemId)).filter((itemId) => Number.isSafeInteger(itemId) && itemId > 0));
    }).catch((error) => {
      itemIdsCache.delete(assets as object);
      throw error;
    });
    itemIdsCache.set(assets as object, pending);
  }
  return pending;
}

// The hot search path reuses this handler instead of rebuilding every Hono route.
async function fetchSearch(request: Request, url: URL, env: AppEnv, context?: Pick<ExecutionContext, 'waitUntil'>): Promise<Response> {
  const started = Date.now();
  let response: Response;
  try {
    response = await withSearchCache(request, url, env, async () => {
      const database = createWorkerDatabase(env)!;
      try {
        // MySQL validates the cursor before issuing SQL; avoid route-level revalidation.
        // CORS 头必须在进入缓存前写入，否则 HIT 响应不带 access-control-allow-origin。
        return withCorsHeaders(await searchResponse(request, createMysqlRepository(database, env.CURSOR_SECRET), env.CURSOR_SECRET, false));
      } finally {
        await closeRequestDatabase(database, request);
      }
    }, context);
  } catch (error) {
    logRequestError('lastroweb.search_error', error, request, { status: 500 });
    response = withCorsHeaders(failureResponse(request, 500));
  }
  recordRequestOutcome(request, response, started, url.pathname);
  return withRequestId(response, requestId(request));
}

async function closeRequestDatabase(database: MysqlDatabase | undefined, request: Request): Promise<void> {
  try {
    await database?.close();
  } catch (error) {
    logRequestError('lastroweb.request_database_close_failed', error, request);
  }
}
