import type { Hono } from 'hono';
import type { MysqlDatabase } from '../db/mysql-client';
import type { AppEnv } from '../env';
import { jsonError, logRequestError, requestId } from '../middleware/errors';
import { logInfo } from '../observability';
import { createActivityRecorder, NOOP_ACTIVITY_RECORDER, type ActivityRecorder } from '../activity/recorder';
import { createActivityRepository } from '../activity/repository';
import { readAuthJson } from '../auth/body';
import { mailRepositoryOptions, resolveAuthConfig } from '../auth/config';
import { createAuthRepository } from '../auth/repository';
import { createSessionService } from '../auth/session-service';
import { assertTrustedWriteOrigin } from '../auth/csrf';
import { trustedAuthClientIp, authRateLimitKey, consumeAuthRateLimit } from '../auth/rate-limit';
import { AuthFailure, type AuthRuntime, type EnabledAuthConfig } from '../auth/types';
import { resolveKeConfig, type KeConfig } from './config';
import { digestToken } from '../auth/crypto';
import { base64UrlDecode, sha256 } from './crypto';
import { createCharacterTransferService } from './character-transfer';
import { createKeRepository, type KeRepository } from './repository';
import { createKeService, type Attestation, type BindInput, type StartInput } from './service';
import { createProfileRepository, type ProfileInput, type ProfileRepository } from './profile-repository';
import { createProfileService } from './profile-service';
import { createSharedProfileRepository } from './shared-profile-repository';
import { createSharedProfileService, type SharedProfileService } from './shared-profile-service';
import { HALL_RATE_LIMITS, registerSharedProfileRoutes } from './shared-profile-router';
import type { ProfileSharingInput } from './shared-profile-types';
import { createTokenRepository, type TokenRepository } from './token-repository';
import { createTokenService, type BearerIdentity } from './token-service';
import { KeFailure, type CharacterReport, type KeLicenseMode } from './types';
import { createBuildRegistry } from './build-registry';
import { createHostedRepository, type HostedRepository } from './hosted/repository';
import { notifyAgents, connectAgent } from './hosted/agent-hub';
import { registerHostedRoutes } from './hosted/router';
import { createDeathRepository } from './death/repository';
import { createDeathService, MAX_REPORT_BYTES, type DeathService } from './death/service';
import type { HostedPrincipal } from './types';

const GENERAL_JSON_LIMIT = 8 * 1024;
const HOUR_MS = 60 * 60 * 1000;
const encoder = new TextEncoder();

const KE_RATE_LIMITS = {
  // 多开/多实例：单账号 100 个实例同时启动 + 重试也需要足够额度，60/h 会误伤。
  bindPerSession: { scope: 'ke_bind_session', limit: 600, windowMs: HOUR_MS },
  transferPerUser: { scope: 'ke_transfer_account', limit: 30, windowMs: HOUR_MS },
  startPerSession: { scope: 'ke_start_session', limit: 600, windowMs: HOUR_MS },
  deviceCodePerIp: { scope: 'ke_device_code_ip', limit: 20, windowMs: HOUR_MS },
  // 查询 + 决定共用：限制已登录账号对验证码的枚举/猜测。
  devicePerSession: { scope: 'ke_device_session', limit: 20, windowMs: 15 * 60 * 1000 },
} as const;

function jsonFailure(c: any, code: string, message: string, status: number, details?: Record<string, unknown>): Response {
  const id = (typeof c.get === 'function' ? c.get('requestId') : undefined) ?? requestId(c.req.raw);
  // jsonError 只支持 retryable/action 两个附加字段；结构化详情（如 active_instances）以 JSON 字符串放进 action，
  // KE 客户端按约定 JSON.parse(error.action) 读取。此契约需与 KE 端钉死。
  return jsonError(code, message, status, id, {
    ...(status === 503 ? { retryable: true } : {}),
    ...(details === undefined ? {} : { action: JSON.stringify(details) }),
  });
}

function unavailable(c: any): Response {
  return jsonFailure(c, 'KE_UNAVAILABLE', '授权服务暂不可用，请稍后重试', 503);
}

function characterOf(report: CharacterReport): { aid: number; cid: number; nid: number } {
  return { aid: report.aid, cid: report.cid, nid: report.nid };
}

function isCharacterBound(error: unknown): boolean {
  return error instanceof KeFailure && error.code === 'KE_CHARACTER_BOUND';
}

function routeFailure(c: any, error: unknown): Response {
  const status = error instanceof KeFailure || error instanceof AuthFailure ? error.status : 503;
  if (status >= 500) logRequestError('lastroweb.ke_error', error, c.req.raw, { status });
  if (error instanceof KeFailure) return jsonFailure(c, error.code, error.publicMessage, error.status, error.details);
  if (error instanceof AuthFailure) {
    if (error.status === 401) return jsonFailure(c, 'KE_AUTH_UNAUTHENTICATED', error.publicMessage, 401);
    if (error.status === 403) return jsonFailure(c, 'KE_AUTH_FORBIDDEN', error.publicMessage, 403);
    return jsonFailure(c, 'KE_BAD_REQUEST', error.publicMessage, error.status);
  }
  return unavailable(c);
}

async function readKeJson(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  try {
    return await readAuthJson(request, maxBytes);
  } catch (error) {
    if (error instanceof AuthFailure) throw new KeFailure('KE_BAD_REQUEST', error.status, error.publicMessage);
    throw error;
  }
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 4294967295 ? value : null;
}

function parseInstanceId(value: unknown): string {
  // instance_id 是 KE 启动时生成的 128-bit 随机值，按 UUID 格式要求，避免客户端自报可预测值削弱反重放/绑定。
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) {
    throw new KeFailure('KE_BAD_REQUEST', 400, '请求字段无效');
  }
  return value;
}

function parseCharacterReport(body: Record<string, unknown>): CharacterReport {
  const aid = positiveInt(body.aid);
  const cid = positiveInt(body.cid);
  const nid = positiveInt(body.nid);
  if (aid === null || cid === null || nid === null) throw new KeFailure('KE_BAD_REQUEST', 400, '请求字段无效');
  return {
    aid,
    cid,
    nid,
    char_name: typeof body.char_name === 'string' ? body.char_name.slice(0, 64) : '',
    base_level: positiveInt(body.base_level),
    job_level: positiveInt(body.job_level),
    job_id: positiveInt(body.job_id),
    map_name: typeof body.map_name === 'string' && body.map_name.length <= 64 ? body.map_name : null,
  };
}

/** 缺省按 auto（旧客户端不带 mode）；出现但不是 auto/manual 视为非法请求。 */
function parseLicenseMode(value: unknown): KeLicenseMode {
  if (value === undefined || value === 'auto') return 'auto';
  if (value === 'manual') return 'manual';
  throw new KeFailure('KE_BAD_REQUEST', 400, '请求字段无效');
}

function parseBuildId(body: Record<string, unknown>): string | null {
  return typeof body.build_id === 'string' && body.build_id.length > 0 && body.build_id.length <= 64 ? body.build_id : null;
}

function parseBuildHash(body: Record<string, unknown>): string | null {
  return typeof body.build_hash === 'string' && /^[0-9a-f]{64}$/iu.test(body.build_hash) ? body.build_hash.toLowerCase() : null;
}

const KE_MODULES = new Set(['network']);
const KEY_MODULES = new Set(['core', 'network']);

function parseKeyModules(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) throw new KeFailure('KE_BAD_REQUEST', 400, '请求字段无效');
  const modules: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !KEY_MODULES.has(item) || modules.includes(item)) {
      throw new KeFailure('KE_BAD_REQUEST', 400, '请求字段无效');
    }
    modules.push(item);
  }
  return modules;
}

/** 额外模块只接受白名单；未知模块直接拒绝，避免客户端误以为拿到了密钥。 */
function parseNeedModules(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 4) throw new KeFailure('KE_BAD_REQUEST', 400, '请求字段无效');
  const modules: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !KE_MODULES.has(item) || modules.includes(item)) {
      throw new KeFailure('KE_BAD_REQUEST', 400, '请求字段无效');
    }
    modules.push(item);
  }
  return modules;
}

function parsePublicKey(body: Record<string, unknown>): Uint8Array | null {
  if (typeof body.ke_pub !== 'string') return null;
  try {
    const bytes = base64UrlDecode(body.ke_pub);
    return bytes.byteLength === 32 ? bytes : null;
  } catch {
    return null;
  }
}

// 三个规则文件的 all 兜底文本：缺失 all 规则会导致 KE 挂机行为异常，因此任何客户端提交的空值都用它兜底，绝不落 NULL。
const DEFAULT_CONTROL_TEXT = {
  mon_control: 'all 1 0 0\n',
  pickupitems: 'all 1\n',
  items_control: 'all 0 0 0\n',
} as const;

function parseControlText(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() !== '' ? value : fallback;
}

export function parseProfileInput(body: Record<string, unknown>): ProfileInput {
  let sharing: ProfileSharingInput | undefined;
  if (body.sharing !== undefined) {
    const value = body.sharing;
    if (value === null || typeof value !== 'object' || Array.isArray(value)
      || !('enabled' in value) || typeof value.enabled !== 'boolean'
      || ('description' in value && typeof value.description !== 'string')) {
      throw new KeFailure('KE_BAD_REQUEST', 400, '共享配置字段无效');
    }
    sharing = { enabled: value.enabled, ...('description' in value ? { description: value.description as string } : {}) };
  }
  return {
    name: typeof body.name === 'string' ? body.name : '',
    config_text: typeof body.config_text === 'string' ? body.config_text : '',
    mon_control: parseControlText(body.mon_control, DEFAULT_CONTROL_TEXT.mon_control),
    pickupitems: parseControlText(body.pickupitems, DEFAULT_CONTROL_TEXT.pickupitems),
    items_control: parseControlText(body.items_control, DEFAULT_CONTROL_TEXT.items_control),
    timeouts: typeof body.timeouts === 'string' ? body.timeouts : null,
    ...(sharing === undefined ? {} : { sharing }),
  };
}

function parseQueryPositive(value: string | undefined): number | null {
  if (value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 4294967295 ? parsed : null;
}

function parseCharacterQuery(c: any): { aid: number; cid: number; nid: number } {
  const aid = parseQueryPositive(c.req.query('aid'));
  const cid = parseQueryPositive(c.req.query('cid'));
  const nid = parseQueryPositive(c.req.query('nid'));
  if (aid === null || cid === null || nid === null) throw new KeFailure('KE_BAD_REQUEST', 400, '请求字段无效');
  return { aid, cid, nid };
}

function parseRowId(value: string): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new KeFailure('KE_BAD_REQUEST', 400, '请求字段无效');
  return id;
}

async function clientHashes(request: Request, env: AppEnv): Promise<{ ipHash: Uint8Array; uaHash: Uint8Array }> {
  const ip = trustedAuthClientIp(request, env.ENVIRONMENT, env.LTSD_PROXY_SHARED_SECRET);
  const ua = request.headers.get('user-agent') ?? '';
  const [ipHash, uaHash] = await Promise.all([sha256(encoder.encode(ip)), sha256(encoder.encode(ua))]);
  return { ipHash, uaHash };
}

async function attestation(request: Request, env: AppEnv, body: Record<string, unknown>): Promise<Attestation> {
  return {
    buildId: parseBuildId(body),
    buildHash: parseBuildHash(body),
    ...(await clientHashes(request, env)),
  };
}

/** 限流主体：会话 cookie（网页）、KE token（以 token id 区分，不把 token 本身喂进去）或来源 IP（匿名接口）。 */
type RateSubject = { kind: 'session' | 'action' | 'ip'; value: string };

async function assertKeRateLimit(
  handlers: { authConfig: EnabledAuthConfig; authRepository: ReturnType<typeof createAuthRepository> },
  subject: RateSubject,
  rule: { scope: string; limit: number; windowMs: number },
  now: () => number,
): Promise<void> {
  const keyDigest = await authRateLimitKey(handlers.authConfig.rateSecret, subject.kind, subject.value);
  const result = await consumeAuthRateLimit(handlers.authRepository, [
    { kind: 'window', scope: rule.scope, keyDigest, limit: rule.limit, windowMs: rule.windowMs },
  ], now);
  if (!result.allowed) {
    throw new KeFailure('KE_RATE_LIMITED', 429, '请求过于频繁，请稍后重试', { retry_after: result.retryAfter });
  }
}

export function registerKeRoutes(
  app: Hono<any>,
  env: AppEnv,
  database?: MysqlDatabase,
  runtime?: AuthRuntime,
  activity?: ActivityRecorder,
): void {
  const authRuntime = runtime ?? { now: () => Date.now(), fetch: globalThis.fetch };
  const transfers = database === undefined ? null : createCharacterTransferService(database, authRuntime.now);
  const recorder = activity
    ?? (database ? createActivityRecorder(createActivityRepository(database), env.ENVIRONMENT) : NOOP_ACTIVITY_RECORDER);
  const buildRegistry = database ? createBuildRegistry(database) : undefined;
  const databaseBuildGuard = buildRegistry?.assertAllowed;
  let authRepository: ReturnType<typeof createAuthRepository> | null = null;
  let keRepository: KeRepository | null = null;
  let profileRepository: ProfileRepository | null = null;
  let tokenRepository: TokenRepository | null = null;
  let hostedRepository: HostedRepository | null = null;
  let sharedProfileService: SharedProfileService | null = null;
  let authConfig: EnabledAuthConfig | null | undefined;

  const setup = (request: Request): { authConfig: EnabledAuthConfig; authRepository: ReturnType<typeof createAuthRepository>; keRepository: KeRepository; profileRepository: ProfileRepository; tokenRepository: TokenRepository } | null => {
    if (database === undefined) return null;
    if (authConfig === undefined) {
      try {
        const candidate = resolveAuthConfig(env);
        authConfig = candidate.enabled ? candidate : null;
      } catch (error) {
        logRequestError('lastroweb.ke_error', error, request, { operation: 'resolve_auth_config', status: 503 });
        return null;
      }
    }
    if (authConfig === null) return null;
    if (authRepository === null) {
      authRepository = createAuthRepository(database, mailRepositoryOptions(authConfig));
    }
    if (keRepository === null) keRepository = createKeRepository(database);
    if (profileRepository === null) profileRepository = createProfileRepository(database);
    if (tokenRepository === null) tokenRepository = createTokenRepository(database);
    return { authConfig, authRepository, keRepository, profileRepository, tokenRepository };
  };

  registerSharedProfileRoutes(app, {
    setup: (request) => {
      const handlers = setup(request);
      if (!handlers || database === undefined) return null;
      sharedProfileService ??= createSharedProfileService(createSharedProfileRepository(database), authRuntime.now);
      return { ...handlers, sharedProfileService };
    },
    runtime: authRuntime,
    readJson: readKeJson,
    rateLimit: assertKeRateLimit,
    failure: routeFailure,
    unavailable,
  });

  // 仅授权端点（bind/start/heartbeat/stop）依赖 license 私钥与 K_core；Profile/角色列表只依赖账号体系，
  // 因此 KE 密钥未配置或配置有误时，配置编辑器仍可使用。
  const licenseSetup = async (request: Request): Promise<(NonNullable<ReturnType<typeof setup>> & { keConfig: KeConfig }) | null> => {
    const handlers = setup(request);
    if (!handlers || !buildRegistry) return null;
    try {
      // 每次读取 policy，首次登记启用后立即忽略旧 secret；数据库异常不得降级到 bootstrap。
      const enforced = await buildRegistry.isEnforced();
      const keConfig = resolveKeConfig(env, handlers.authConfig, enforced ? 'enforced' : 'bootstrap');
      return { ...handlers, keConfig };
    } catch (error) {
      logRequestError('lastroweb.ke_error', error, request, { operation: 'resolve_license_config', status: 503 });
      return null;
    }
  };

  registerHostedRoutes(app, {
    licenseSetup,
    repository: () => {
      if (database === undefined) return null;
      hostedRepository ??= createHostedRepository(database);
      return hostedRepository;
    },
    runtime: authRuntime,
    rateLimit: assertKeRateLimit,
    failure: routeFailure,
    unavailable,
    log: logInfo,
    ...(env.AGENT_HUB
      ? {
        notify: (agentIds) => notifyAgents(env.AGENT_HUB, agentIds),
        connectPush: (agentId, request) => connectAgent(env.AGENT_HUB!, agentId, request),
      }
      : {}),
  });

  const tokenService = (handlers: NonNullable<ReturnType<typeof setup>>) =>
    createTokenService(handlers.tokenRepository, { siteUrl: handlers.authConfig.authSiteUrl }, authRuntime.now);
  const bearerIdentity = (handlers: NonNullable<ReturnType<typeof setup>>, request: Request) =>
    tokenService(handlers).authenticate(request.headers.get('authorization'));
  /**
   * 实例端点（bind / start / heartbeat / stop）的 Bearer 身份：先按用户设备 token 认证，找不到再按托管 token 认证。
   * 托管 token 只在这四个端点和 profiles/active（限本实例角色）有效，其余端点一律只认用户设备 token。
   */
  const instanceIdentity = async (handlers: NonNullable<ReturnType<typeof setup>>, request: Request): Promise<BearerIdentity & { hosted?: HostedPrincipal }> => {
    try {
      return await bearerIdentity(handlers, request);
    } catch (error) {
      if (!(error instanceof KeFailure) || error.status !== 401 || database === undefined) throw error;
      hostedRepository ??= createHostedRepository(database);
      const header = request.headers.get('authorization')?.trim() ?? '';
      const match = /^Bearer\s+ke1_([A-Za-z0-9_-]{43})$/iu.exec(header);
      if (!match) throw error;
      let digest: Uint8Array;
      try {
        digest = await digestToken(match[1]!);
      } catch {
        throw error;
      }
      const record = await hostedRepository.readHostedBearer(digest, authRuntime.now());
      if (record === null) throw error;
      return { tokenId: record.tokenId, userId: String(record.userId), hosted: { instanceId: record.instanceId, epoch: record.epoch, launchSeq: record.launchSeq } };
    }
  };
  const tokenSubject = (identity: { tokenId: number; hosted?: HostedPrincipal }): RateSubject => ({ kind: 'action', value: `${identity.hosted ? 'ke-hosted' : 'ke-token'}:${identity.tokenId}` });

  /** 设备码兑换成功：用刚签发的令牌反查批准者；查询或写入出错都不能影响原响应。 */
  const recordDeviceToken = async (request: Request, handlers: NonNullable<ReturnType<typeof setup>>, accessToken: string): Promise<void> => {
    try {
      const issued = await tokenService(handlers).authenticate(`Bearer ${accessToken}`);
      await recorder.record(request, { userId: issued.userId, event: 'KE_DEVICE_TOKEN', requestId: requestId(request) });
    } catch (error) {
      logRequestError('lastroweb.activity_log_error', error, request, { event: 'KE_DEVICE_TOKEN' });
    }
  };

  // 认证模型：
  // - KE 运行在 IWA（isolated-app://…），与站点跨站，拿不到会话 cookie，只用 `Authorization: Bearer ke1_…`。
  //   KE 运行时端点和创建换绑申请**不接受 cookie**，因此没有 CSRF 面，
  //   也不能（不应）校验站点 Origin。CORS 的 allow-origin 是 `*`，Bearer 不属于「凭据」，不受该限制。
  // - /ke 网页编辑器与设备授权页与站点同源，用会话 cookie：带 JSON body 的接口要求 application/json，
  //   PUT/DELETE 不在 CORS 允许的方法内；无 body 的写操作以及设备授权的决定，额外校验 Origin（assertTrustedWriteOrigin），
  //   补上 SameSite=Lax 拦不住的同站其他来源（兄弟子域）。
  app.post('/api/v1/ke/instances/bind', async (c: any) => {
    const handlers = await licenseSetup(c.req.raw);
    if (!handlers) return unavailable(c);
    let identity: (BearerIdentity & { hosted?: HostedPrincipal }) | undefined;
    let input: BindInput | undefined;
    try {
      identity = await instanceIdentity(handlers, c.req.raw);
      const body = await readKeJson(c.req.raw, GENERAL_JSON_LIMIT);
      await assertKeRateLimit(handlers, tokenSubject(identity), KE_RATE_LIMITS.bindPerSession, authRuntime.now);
      input = {
        instanceId: parseInstanceId(body.instance_id),
        hosted: identity.hosted,
        report: parseCharacterReport(body),
        needWasmKey: body.need_wasm_key === true,
        needModules: parseNeedModules(body.need_modules),
        kePublicKey: parsePublicKey(body),
        ...(await attestation(c.req.raw, env, body)),
      };
      const result = await createKeService(handlers.keRepository, handlers.keConfig, authRuntime.now, databaseBuildGuard).bind(identity.userId, input);
      await recorder.record(c.req.raw, {
        userId: identity.userId, event: 'KE_BIND', character: characterOf(input.report), ref: input.instanceId, requestId: requestId(c.req.raw),
      });
      return c.json(result, 200, { 'cache-control': 'no-store' });
    } catch (error) {
      // 事务已回滚；记录失败只写日志，原错误照常返回。
      if (identity && input && isCharacterBound(error)) {
        await recorder.record(c.req.raw, {
          userId: identity.userId, event: 'KE_BIND', result: 'FAILURE', character: characterOf(input.report), ref: input.instanceId, requestId: requestId(c.req.raw),
        });
      }
      return routeFailure(c, error);
    }
  });

  app.post('/api/v1/ke/character-transfer-requests', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers || !transfers) return unavailable(c);
    try {
      const identity = await bearerIdentity(handlers, c.req.raw);
      const body = await readKeJson(c.req.raw, GENERAL_JSON_LIMIT);
      const character = characterOf(parseCharacterReport(body));
      await assertKeRateLimit(handlers, { kind: 'action', value: `user:${identity.userId}` }, KE_RATE_LIMITS.transferPerUser, authRuntime.now);
      return c.json(await transfers.request(identity.userId, character), 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  // 登录前领取模块密钥：脱机版的 network 模块必须先解密才能登录；bind 时已经太晚。
  app.post('/api/v1/ke/modules/keys', async (c: any) => {
    const handlers = await licenseSetup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      const identity = await bearerIdentity(handlers, c.req.raw);
      const body = await readKeJson(c.req.raw, GENERAL_JSON_LIMIT);
      const result = await createKeService(handlers.keRepository, handlers.keConfig, authRuntime.now, databaseBuildGuard).moduleKeys(identity.userId, {
        instanceId: parseInstanceId(body.instance_id),
        modules: parseKeyModules(body.modules),
        kePublicKey: parsePublicKey(body),
      });
      return c.json(result, 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.post('/api/v1/ke/instances/:id/start', async (c: any) => {
    const handlers = await licenseSetup(c.req.raw);
    if (!handlers) return unavailable(c);
    let identity: (BearerIdentity & { hosted?: HostedPrincipal }) | undefined;
    let input: StartInput | undefined;
    try {
      identity = await instanceIdentity(handlers, c.req.raw);
      const body = await readKeJson(c.req.raw, GENERAL_JSON_LIMIT);
      await assertKeRateLimit(handlers, tokenSubject(identity), KE_RATE_LIMITS.startPerSession, authRuntime.now);
      input = {
        instanceId: parseInstanceId(c.req.param('id')),
        hosted: identity.hosted,
        kickInstanceId: typeof body.kick_instance_id === 'string' && body.kick_instance_id.length > 0 && body.kick_instance_id.length <= 36 ? body.kick_instance_id : null,
        mode: parseLicenseMode(body.mode),
        report: parseCharacterReport(body),
        needWasmKey: body.need_wasm_key === true,
        needModules: parseNeedModules(body.need_modules),
        kePublicKey: parsePublicKey(body),
        ...(await attestation(c.req.raw, env, body)),
      };
      const result = await createKeService(handlers.keRepository, handlers.keConfig, authRuntime.now, databaseBuildGuard).start(identity.userId, input);
      await recorder.record(c.req.raw, {
        userId: identity.userId, event: 'KE_START', character: characterOf(input.report), ref: input.instanceId, requestId: requestId(c.req.raw),
      });
      return c.json(result, 200, { 'cache-control': 'no-store' });
    } catch (error) {
      if (identity && input && isCharacterBound(error)) {
        await recorder.record(c.req.raw, {
          userId: identity.userId, event: 'KE_START', result: 'FAILURE', character: characterOf(input.report), ref: input.instanceId, requestId: requestId(c.req.raw),
        });
      }
      return routeFailure(c, error);
    }
  });

  app.post('/api/v1/ke/instances/:id/heartbeat', async (c: any) => {
    const handlers = await licenseSetup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      const identity = await instanceIdentity(handlers, c.req.raw);
      const body = await readKeJson(c.req.raw, GENERAL_JSON_LIMIT);
      const ts = typeof body.ts === 'number' && Number.isSafeInteger(body.ts) ? body.ts : 0;
      const instanceId = parseInstanceId(c.req.param('id'));
      const report = parseCharacterReport(body);
      const result = await createKeService(handlers.keRepository, handlers.keConfig, authRuntime.now, databaseBuildGuard).heartbeat(
        identity.userId,
        instanceId,
        report,
        ts,
        await attestation(c.req.raw, env, body),
        { hosted: identity.hosted, status: body.status },
      );
      await recorder.recordHeartbeat(c.req.raw, {
        userId: identity.userId, event: 'KE_HEARTBEAT', character: characterOf(report), ref: instanceId, requestId: requestId(c.req.raw),
      });
      return c.json(result, 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  // —— 死亡报告 ——
  const deathServiceFor = (handlers: NonNullable<ReturnType<typeof setup>>): DeathService | null => {
    if (database === undefined) return null;
    return createDeathService({
      repository: createDeathRepository(database),
      profiles: createProfileService(handlers.profileRepository, authRuntime.now),
      now: authRuntime.now,
    });
  };
  const notifyHosted = async (request: Request, agentIds: string[]): Promise<void> => {
    if (agentIds.length === 0 || !env.AGENT_HUB) return;
    try {
      await notifyAgents(env.AGENT_HUB, agentIds);
    } catch (error) {
      logRequestError('lastroweb.hosted_notify_failed', error, request, { agent_count: agentIds.length });
    }
  };
  const DEATH_RATE = { scope: 'ke_death_report', limit: 10, windowMs: 60 * 1000 } as const;
  const parseReportKey = (value: string): string => {
    if (!/^[\w-]{1,64}$/u.test(value)) throw new KeFailure('KE_BAD_REQUEST', 400, '请求字段无效');
    return value;
  };
  const parseHostedId = (value: string): string => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) throw new KeFailure('KE_BAD_REQUEST', 400, '请求字段无效');
    return value.toLowerCase();
  };

  // 托管 core 上报（实例身份）；脱机版不上传。
  app.post('/api/v1/ke/instances/:id/death-reports', async (c: any) => {
    const handlers = setup(c.req.raw);
    const death = handlers ? deathServiceFor(handlers) : null;
    if (!handlers || !death) return unavailable(c);
    try {
      const identity = await instanceIdentity(handlers, c.req.raw);
      const instanceId = parseHostedId(c.req.param('id'));
      if (!identity.hosted || identity.hosted.instanceId !== instanceId) throw new KeFailure('KE_NOT_HOSTED', 403, '只有托管实例可以上传死亡报告');
      await assertKeRateLimit(handlers, { kind: 'action', value: `ke-death:${instanceId}` }, DEATH_RATE, authRuntime.now);
      const body = await readKeJson(c.req.raw, MAX_REPORT_BYTES + 1024);
      const result = await death.ingest(identity.userId, instanceId, body.report);
      return c.json(result, 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  // 托管页（会话 cookie）：列表、详情、一键应用/撤销。
  app.get('/api/v1/ke/hosted/:id/death-reports', async (c: any) => {
    const handlers = setup(c.req.raw);
    const death = handlers ? deathServiceFor(handlers) : null;
    if (!handlers || !death) return unavailable(c);
    try {
      const identity = await createSessionService(handlers.authRepository, handlers.authConfig, authRuntime).authenticate(c.req.raw);
      return c.json(await death.list(identity.userId, parseHostedId(c.req.param('id'))), 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.get('/api/v1/ke/hosted/:id/death-reports/:reportKey', async (c: any) => {
    const handlers = setup(c.req.raw);
    const death = handlers ? deathServiceFor(handlers) : null;
    if (!handlers || !death) return unavailable(c);
    try {
      const identity = await createSessionService(handlers.authRepository, handlers.authConfig, authRuntime).authenticate(c.req.raw);
      return c.json(await death.get(identity.userId, parseHostedId(c.req.param('id')), parseReportKey(c.req.param('reportKey'))), 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.post('/api/v1/ke/hosted/:id/death-reports/:reportKey/fixes/:fixId', async (c: any) => {
    const handlers = setup(c.req.raw);
    const death = handlers ? deathServiceFor(handlers) : null;
    if (!handlers || !death) return unavailable(c);
    try {
      assertTrustedWriteOrigin(c.req.raw, handlers.authConfig);
      const body = await readKeJson(c.req.raw, GENERAL_JSON_LIMIT);
      if (body.action !== 'apply' && body.action !== 'undo') throw new KeFailure('KE_BAD_REQUEST', 400, '请求字段无效');
      const identity = await createSessionService(handlers.authRepository, handlers.authConfig, authRuntime).authenticate(c.req.raw);
      await assertKeRateLimit(handlers, { kind: 'session', value: identity.sessionToken }, { scope: 'ke_death_fix', limit: 60, windowMs: HOUR_MS }, authRuntime.now);
      const fixId = c.req.param('fixId');
      if (!/^f\d$/u.test(fixId)) throw new KeFailure('KE_BAD_REQUEST', 400, '请求字段无效');
      const result = await death.applyFix(identity.userId, parseHostedId(c.req.param('id')), parseReportKey(c.req.param('reportKey')), fixId, body.action);
      await notifyHosted(c.req.raw, result.notify);
      return c.json({ fixesState: result.fixesState }, 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  // 脱机 App（用户设备 token，不接受托管 token）：对角色当前配置应用补丁。
  app.post('/api/v1/ke/profiles/active/patch', async (c: any) => {
    const handlers = setup(c.req.raw);
    const death = handlers ? deathServiceFor(handlers) : null;
    if (!handlers || !death) return unavailable(c);
    try {
      const identity = await bearerIdentity(handlers, c.req.raw);
      const body = await readKeJson(c.req.raw, GENERAL_JSON_LIMIT);
      const { aid, cid, nid } = parseCharacterReport(body);
      await assertKeRateLimit(handlers, tokenSubject(identity), { scope: 'ke_profile_patch', limit: 60, windowMs: HOUR_MS }, authRuntime.now);
      return c.json(await death.patchActive(identity.userId, aid, cid, nid, body.patch as never), 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.post('/api/v1/ke/instances/:id/stop', async (c: any) => {
    const handlers = await licenseSetup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      const identity = await instanceIdentity(handlers, c.req.raw);
      await createKeService(handlers.keRepository, handlers.keConfig, authRuntime.now).stop(identity.userId, parseInstanceId(c.req.param('id')), identity.hosted);
      return c.newResponse(null, 204, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  // —— KE 自身：账号信息与退出登录（Bearer）——
  app.get('/api/v1/ke/me', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      const identity = await bearerIdentity(handlers, c.req.raw);
      const profile = await handlers.authRepository.readProfile(identity.userId);
      if (!profile) throw new KeFailure('KE_AUTH_UNAUTHENTICATED', 401, '请先登录');
      return c.json({ user: { id: profile.id, display_name: profile.display_name } }, 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.post('/api/v1/ke/token/revoke', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      const identity = await bearerIdentity(handlers, c.req.raw);
      await tokenService(handlers).revoke(identity.userId, identity.tokenId);
      return c.newResponse(null, 204, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  // —— 设备授权（KE 登录 LTSD）：匿名发起 + 匿名轮询；用户在网页（cookie）核对验证码并决定 ——
  app.post('/api/v1/ke/device/code', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      const body = await readKeJson(c.req.raw, GENERAL_JSON_LIMIT);
      await assertKeRateLimit(handlers, { kind: 'ip', value: trustedAuthClientIp(c.req.raw, env.ENVIRONMENT, env.LTSD_PROXY_SHARED_SECRET) }, KE_RATE_LIMITS.deviceCodePerIp, authRuntime.now);
      const result = await tokenService(handlers).createDeviceCode({ label: body.label, ...(await clientHashes(c.req.raw, env)) });
      return c.json(result, 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.post('/api/v1/ke/device/token', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      const body = await readKeJson(c.req.raw, GENERAL_JSON_LIMIT);
      const result = await tokenService(handlers).poll(body.device_code, await clientHashes(c.req.raw, env));
      if (result.status === 'approved') await recordDeviceToken(c.req.raw, handlers, result.access_token);
      return c.json(result, 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.get('/api/v1/ke/device/lookup', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      const identity = await createSessionService(handlers.authRepository, handlers.authConfig, authRuntime).authenticate(c.req.raw);
      await assertKeRateLimit(handlers, { kind: 'session', value: identity.sessionToken }, KE_RATE_LIMITS.devicePerSession, authRuntime.now);
      const result = await tokenService(handlers).lookup(c.req.query('user_code'));
      return c.json(result, 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.post('/api/v1/ke/device/decision', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      assertTrustedWriteOrigin(c.req.raw, handlers.authConfig);
      const identity = await createSessionService(handlers.authRepository, handlers.authConfig, authRuntime).authenticate(c.req.raw);
      const body = await readKeJson(c.req.raw, GENERAL_JSON_LIMIT);
      if (typeof body.approve !== 'boolean') throw new KeFailure('KE_BAD_REQUEST', 400, '请求字段无效');
      await assertKeRateLimit(handlers, { kind: 'session', value: identity.sessionToken }, KE_RATE_LIMITS.devicePerSession, authRuntime.now);
      await tokenService(handlers).decide(identity.userId, body.user_code, body.approve);
      if (body.approve) {
        await recorder.record(c.req.raw, { userId: identity.userId, event: 'KE_DEVICE_APPROVE', requestId: requestId(c.req.raw) });
      }
      return c.newResponse(null, 204, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  // —— 已授权设备管理（网页，cookie）——
  app.get('/api/v1/ke/tokens', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      const identity = await createSessionService(handlers.authRepository, handlers.authConfig, authRuntime).authenticate(c.req.raw);
      const tokens = await tokenService(handlers).list(identity.userId);
      return c.json({ tokens }, 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.delete('/api/v1/ke/tokens/:id', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      assertTrustedWriteOrigin(c.req.raw, handlers.authConfig);
      const identity = await createSessionService(handlers.authRepository, handlers.authConfig, authRuntime).authenticate(c.req.raw);
      await tokenService(handlers).revoke(identity.userId, parseRowId(c.req.param('id')));
      return c.newResponse(null, 204, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.get('/api/v1/ke/characters', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      const identity = await createSessionService(handlers.authRepository, handlers.authConfig, authRuntime).authenticate(c.req.raw);
      const characters = await handlers.keRepository.listCharacters(Number(identity.userId));
      return c.json({ characters }, 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.get('/api/v1/ke/character-transfer-requests', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers || !transfers) return unavailable(c);
    try {
      const identity = await createSessionService(handlers.authRepository, handlers.authConfig, authRuntime).authenticate(c.req.raw);
      return c.json(await transfers.list(identity.userId), 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.post('/api/v1/ke/character-transfer-requests/:id/decision', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers || !transfers) return unavailable(c);
    try {
      assertTrustedWriteOrigin(c.req.raw, handlers.authConfig);
      const identity = await createSessionService(handlers.authRepository, handlers.authConfig, authRuntime).authenticate(c.req.raw);
      const body = await readKeJson(c.req.raw, GENERAL_JSON_LIMIT);
      if (typeof body.approve !== 'boolean') throw new KeFailure('KE_BAD_REQUEST', 400, '请求字段无效');
      await transfers.decide(identity.userId, parseRowId(c.req.param('id')), body.approve);
      return c.newResponse(null, 204, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.get('/api/v1/ke/profiles', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      const identity = await createSessionService(handlers.authRepository, handlers.authConfig, authRuntime).authenticate(c.req.raw);
      const { aid, cid, nid } = parseCharacterQuery(c);
      const profiles = await createProfileService(handlers.profileRepository, authRuntime.now).list(identity.userId, aid, cid, nid);
      return c.json({ profiles: profiles.map((profile) => ({ id: profile.id, name: profile.name, is_active: profile.is_active, sharing: profile.sharing ?? null })) }, 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.get('/api/v1/ke/profiles/active', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      const identity = await instanceIdentity(handlers, c.req.raw);
      const { aid, cid, nid } = parseCharacterQuery(c);
      if (identity.hosted) {
        // 托管 token 只能读本实例所属角色的配置（不能借它读用户其他角色的配置）。
        hostedRepository ??= createHostedRepository(database!);
        const hostedRow = await hostedRepository.transaction((tx) => tx.findHosted(identity.hosted!.instanceId));
        if (!hostedRow || hostedRow.aid !== aid || hostedRow.cid !== cid || hostedRow.nid !== nid) {
          throw new KeFailure('KE_AUTH_FORBIDDEN', 403, '实例不属于当前授权');
        }
      }
      const active = await createProfileService(handlers.profileRepository, authRuntime.now).fetchActive(identity.userId, aid, cid, nid);
      return c.json(active, 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.get('/api/v1/ke/profiles/:id', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      const identity = await createSessionService(handlers.authRepository, handlers.authConfig, authRuntime).authenticate(c.req.raw);
      const profile = await createProfileService(handlers.profileRepository, authRuntime.now).getById(identity.userId, parseRowId(c.req.param('id')));
      return c.json(profile, 200, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.post('/api/v1/ke/profiles', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      const body = await readKeJson(c.req.raw, env.MAX_BODY_BYTES);
      const input = parseProfileInput(body);
      if (input.sharing?.enabled) assertTrustedWriteOrigin(c.req.raw, handlers.authConfig);
      const identity = await createSessionService(handlers.authRepository, handlers.authConfig, authRuntime).authenticate(c.req.raw);
      const { aid, cid, nid } = parseCharacterReport(body);
      if (input.sharing?.enabled) await assertKeRateLimit(handlers, { kind: 'action', value: `user:${identity.userId}` }, HALL_RATE_LIMITS.share, authRuntime.now);
      const result = await createProfileService(handlers.profileRepository, authRuntime.now).create(identity.userId, aid, cid, nid, input);
      return c.json(result, 201, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.put('/api/v1/ke/profiles/:id', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      const body = await readKeJson(c.req.raw, env.MAX_BODY_BYTES);
      const input = parseProfileInput(body);
      if (input.sharing?.enabled) assertTrustedWriteOrigin(c.req.raw, handlers.authConfig);
      const identity = await createSessionService(handlers.authRepository, handlers.authConfig, authRuntime).authenticate(c.req.raw);
      if (input.sharing?.enabled) await assertKeRateLimit(handlers, { kind: 'action', value: `user:${identity.userId}` }, HALL_RATE_LIMITS.share, authRuntime.now);
      await createProfileService(handlers.profileRepository, authRuntime.now).update(identity.userId, parseRowId(c.req.param('id')), input);
      return c.newResponse(null, 204, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.post('/api/v1/ke/profiles/:id/activate', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      assertTrustedWriteOrigin(c.req.raw, handlers.authConfig);
      const identity = await createSessionService(handlers.authRepository, handlers.authConfig, authRuntime).authenticate(c.req.raw);
      await createProfileService(handlers.profileRepository, authRuntime.now).activate(identity.userId, parseRowId(c.req.param('id')));
      return c.newResponse(null, 204, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });

  app.delete('/api/v1/ke/profiles/:id', async (c: any) => {
    const handlers = setup(c.req.raw);
    if (!handlers) return unavailable(c);
    try {
      assertTrustedWriteOrigin(c.req.raw, handlers.authConfig);
      const identity = await createSessionService(handlers.authRepository, handlers.authConfig, authRuntime).authenticate(c.req.raw);
      await createProfileService(handlers.profileRepository, authRuntime.now).remove(identity.userId, parseRowId(c.req.param('id')));
      return c.newResponse(null, 204, { 'cache-control': 'no-store' });
    } catch (error) {
      return routeFailure(c, error);
    }
  });
}
