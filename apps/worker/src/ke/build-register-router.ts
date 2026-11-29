import type { Hono } from 'hono';
import type { AppEnv } from '../env';
import type { MysqlDatabase } from '../db/mysql-client';
import { readAuthJson } from '../auth/body';
import { AuthFailure } from '../auth/types';
import { jsonError, logRequestError, requestId } from '../middleware/errors';
import { KeFailure } from './types';
import { validateBuildRegistration, verifyGithubBuildPublisher } from './build-publisher';
import { createBuildRegistry } from './build-registry';

export function registerKeBuildRoutes(app: Hono<{ Bindings: AppEnv; Variables: { requestId: string } }>, env: AppEnv,
  database?: MysqlDatabase, verifyPublisher = verifyGithubBuildPublisher): void {
  app.post('/api/v1/ke/builds/register', async c => {
    c.header('cache-control', 'no-store');
    try {
      const authorization = c.req.header('authorization') ?? '';
      const match = /^Bearer ([A-Za-z0-9_.-]+)$/u.exec(authorization);
      if (!match || authorization.length > 17 * 1024) throw new KeFailure('KE_BUILD_PUBLISHER_UNAUTHORIZED', 401, '构建登记身份无效');
      const input = validateBuildRegistration(await readAuthJson(c.req.raw, 8192));
      const publisher = await verifyPublisher(match[1]!, input);
      if (!database || env.AUTH_ENABLED !== 'true' || env.ENVIRONMENT !== 'production') throw new KeFailure('KE_UNAVAILABLE', 503, '构建登记服务暂不可用');
      const keyVersion = Number(env.KE_CORE_KEY_VERSION ?? '1');
      if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) throw new KeFailure('KE_UNAVAILABLE', 503, '构建登记服务暂不可用');
      if (input.core_key_version !== keyVersion) throw new KeFailure('KE_BUILD_KEY_VERSION_MISMATCH', 409, '构建密钥版本与授权服务器不一致');
      if (input.standalone_package_id !== undefined) {
        // 脱机包必须与线上 network 密钥版本一致，否则登记成功也无法下发可用密钥。
        if (!env.KE_NETWORK_KEY) throw new KeFailure('KE_UNAVAILABLE', 503, '构建登记服务暂不可用');
        const networkVersion = Number(env.KE_NETWORK_KEY_VERSION ?? '1');
        if (!Number.isSafeInteger(networkVersion) || networkVersion < 1) throw new KeFailure('KE_UNAVAILABLE', 503, '构建登记服务暂不可用');
        if (input.network_key_version !== networkVersion) throw new KeFailure('KE_BUILD_KEY_VERSION_MISMATCH', 409, '构建密钥版本与授权服务器不一致');
      }
      const result = await createBuildRegistry(database).register(input, publisher, Date.now());
      return c.json(result, 200);
    } catch (error) {
      const status = error instanceof KeFailure || error instanceof AuthFailure ? error.status : 503;
      const code = error instanceof KeFailure ? error.code : error instanceof AuthFailure ? 'KE_BAD_REQUEST' : 'KE_UNAVAILABLE';
      const id = c.get('requestId') ?? requestId(c.req.raw);
      if (status >= 500) logRequestError('lastroweb.ke_build_registration_error', error, c.req.raw, { code, status });
      const message = error instanceof KeFailure && error.code !== 'KE_UNAVAILABLE' || error instanceof AuthFailure
        ? error.publicMessage
        : '构建登记服务暂不可用，请稍后重试';
      return jsonError(code, message, status, id, status === 503 ? { retryable: true } : {});
    }
  });
}
