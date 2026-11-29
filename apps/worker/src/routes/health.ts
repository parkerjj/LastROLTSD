import type { AppEnv } from '../env';
import { hasMysqlConnection } from '../db/mysql-connection';
import type { MysqlDatabase } from '../db/mysql-client';
import { mysqlErrorContext } from '../db/mysql-error-context';
import { logRequestError } from '../middleware/errors';
import { logError } from '../observability';

export async function healthPayload(env: AppEnv, database?: Pick<MysqlDatabase, 'healthcheck'>, request?: Request): Promise<{ ok: true; version: string; environment: string; db: 'unconfigured' | 'ok' | 'error' }> {
  let db: 'unconfigured' | 'ok' | 'error' = 'unconfigured';
  if (hasMysqlConnection(env)) {
    try {
      if (!database) throw new Error('database is unavailable');
      await database.healthcheck();
      db = 'ok';
    } catch (error) {
      const context = mysqlErrorContext(error);
      if (request) logRequestError('lastroweb.mysql_health_error', error, request, context);
      else logError('lastroweb.mysql_health_error', error, context);
      db = 'error';
    }
  }
  return { ok: true, version: env.BUILD_VERSION, environment: env.ENVIRONMENT, db };
}
