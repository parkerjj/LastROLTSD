export class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly requestId: string | null = null,
  ) {
    super(message);
    this.name = 'RequestError';
  }
}

export class UserMessageError extends Error {}

type ErrorConstructor = (status: number, code: string, message: string, requestId: string | null) => RequestError;
const requestError: ErrorConstructor = (status, code, message, requestId) => new RequestError(status, code, message, requestId);

export async function fetchResponse(
  input: RequestInfo | URL,
  init?: RequestInit,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<Response> {
  try {
    return await fetcher(input, init);
  } catch (error) {
    if (init?.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
    throw new RequestError(0, 'NETWORK_ERROR', '网络连接失败');
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function requestId(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,100}$/u.test(value) ? value : null;
}

function responseRequestId(response: Response): string | null {
  return requestId(response.headers.get('x-request-id'));
}

export async function readRequestError(response: Response, createError = requestError): Promise<RequestError> {
  const body: unknown = await response.json().catch(() => null);
  const error = record(record(body)?.error);
  const code = typeof error?.code === 'string' ? error.code : 'REQUEST_FAILED';
  const message = typeof error?.message === 'string' ? error.message : '';
  return createError(response.status, code, message, responseRequestId(response) ?? requestId(error?.request_id));
}

export async function readJsonResponse<T>(response: Response, createError = requestError): Promise<T> {
  if (!response.ok) throw await readRequestError(response, createError);
  if (response.status === 204) return undefined as T;
  try {
    return await response.json() as T;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw createError(response.status, 'INVALID_RESPONSE', '', responseRequestId(response));
  }
}

const messagesByCode: Readonly<Partial<Record<string, string>>> = {
  AUTH_INVALID_CREDENTIALS: '邮箱或密码不正确，或账号暂不可用。',
  AUTH_CSRF_INVALID: '请求验证已失效，请刷新页面后重试。',
  AUTH_CSRF_MISSING: '请求验证已失效，请刷新页面后重试。',
  COMMERCE_PROMOTION_FIRST_ORDER_ONLY: '此优惠码仅限首次购买。请移除优惠码后继续结账。',
  COMMERCE_PROMOTION_UNAVAILABLE: '暂时无法向 Stripe 验证优惠码。可稍后再试，或移除优惠码后查看报价。',
  KE_DEVICE_NOT_FOUND: '验证码无效或已过期，请回到 KoreEngine 重新发起登录。',
  KE_TOKEN_NOT_FOUND: '该设备已被撤销或不存在。',
  auth_unavailable: '账号验证暂时无法完成。请保留已填写的信息，稍后重试。',
  payload_too_large: '提交内容太长，请缩短后再试。',
  upstream_unavailable: 'LastRO 官方接口暂时无法提供账号状态。请稍后重新查询。',
};

function actionableServerMessage(error: RequestError): string | null {
  const message = error.message.trim();
  // Known application errors may include field-specific guidance from the Worker.
  const domainCode = /^(?:(?:AUTH|ADMIN|COMMERCE|GUESTBOOK|KE|LASTRO|MARKET|OPTION)_[A-Z0-9_]+|bad_request|forbidden|not_found|reply_exists)$/u;
  if (error.status < 400 || error.status >= 500 || !domainCode.test(error.code)) return null;
  if (!/\p{Script=Han}/u.test(message) || !message || message.length > 240 || /[<>\r\n]/u.test(message)) return null;
  return /^(?:请求失败|操作失败|内部错误|服务器错误|服务异常)[。！!]?$/u.test(message) ? null : message;
}

export function userErrorMessage(error: unknown, fallback: string, advice: Partial<Record<number, string>> = {}): string {
  if (error instanceof UserMessageError) return error.message || fallback;
  if (!(error instanceof RequestError)) return fallback;
  const mapped = Object.hasOwn(messagesByCode, error.code) ? messagesByCode[error.code] : undefined;
  if (mapped) return error.status >= 500 ? withReference(mapped, error) : mapped;
  if (error.code === 'NETWORK_ERROR') return withAdvice(fallback, '网络连接失败，请检查网络后重试。');
  if (error.code === 'INVALID_RESPONSE' || error.code === 'AUTH_BAD_RESPONSE') {
    return withReference(withAdvice(fallback, '服务响应异常，请刷新页面后重试。'), error);
  }
  if (Object.hasOwn(advice, error.status)) return withReference(advice[error.status] ?? fallback, error);
  if (error.status === 401) return '登录状态已失效，请重新登录后再试。';
  if (error.status === 429) return '操作过于频繁，请稍等片刻再试。';
  const actionable = actionableServerMessage(error);
  if (actionable) return actionable;
  if (error.status === 400 || error.status === 422) return withReference(withAdvice(fallback, '请检查所选条件或填写内容后再试。'), error);
  if (error.status === 403) return withReference(withAdvice(fallback, '当前账号没有执行此操作的权限。'), error);
  if (error.status === 404) return withReference(withAdvice(fallback, '内容可能已移除，请刷新页面。'), error);
  if (error.status === 409) return withReference(withAdvice(fallback, '内容可能已更新，请刷新后重试。'), error);
  return withReference(fallback, error);
}

function withAdvice(fallback: string, advice: string): string {
  const action = fallback.replace(/[。，]?请(?:稍后)?(?:再试|重试)[。！]?$/u, '').replace(/[。，]$/u, '');
  return action ? `${action}。${advice}` : advice;
}

function withReference(message: string, error: RequestError): string {
  const id = requestId(error.requestId);
  return id ? `${message}（请求编号 ${id}）` : message;
}
