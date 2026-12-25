import { AuthFailure } from '../auth/types';
import { KeFailure } from '../ke/types';
import { jsonError, logRequestError, requestId } from '../middleware/errors';
import type { AdminAuthServices } from './router';
import type { AdminService } from './service';
import { AdminFailure } from './types';

export interface AdminActorIdentity {
  id: number;
  userId: string;
}

export type AdminGuard = (request: Request, write: boolean, work: (actor: AdminActorIdentity, requestId: string) => Promise<Response>) => Promise<Response>;

export const adminUnavailable = (id: string): Response => jsonError('auth_unavailable', '账号服务暂不可用，请稍后重试', 503, id, { retryable: true });

/** 管理接口的统一门禁。顺序固定：先确认登录，再确认是管理员（不是 → 404），最后才对写操作校验 CSRF。 */
export function createAdminGuard(service: Pick<AdminService, 'assertAdmin'>, auth: AdminAuthServices | null): AdminGuard {
  return async (request, write, work) => {
    const id = requestId(request);
    if (!auth) return adminUnavailable(id);
    try {
      const identity = await auth.authenticate(request);
      const actor = { id: Number(identity.userId), userId: identity.userId };
      await service.assertAdmin(actor.id);
      if (write) await auth.assertSession(request, identity);
      return await work(actor, id);
    } catch (error) {
      if (error instanceof AuthFailure || error instanceof AdminFailure || error instanceof KeFailure) {
        if (error.status >= 500) logRequestError('lastroweb.admin_error', error, request, { code: error.code, status: error.status });
        return jsonError(error.code, error.publicMessage, error.status, id);
      }
      logRequestError('lastroweb.admin_error', error, request, { code: 'internal_error', status: 500 });
      const message = write
        ? '无法确认管理操作是否完成，请刷新数据核对后再试'
        : '暂时无法读取管理数据，请稍后重试';
      return jsonError('internal_error', message, 500, id, { retryable: true });
    }
  };
}
