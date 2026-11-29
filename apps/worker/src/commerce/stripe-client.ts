const STRIPE_API_BASE = 'https://api.stripe.com/v1';
const STRIPE_TIMEOUT_MS = 10_000;
export const STRIPE_PUBLIC_ERROR = '支付服务暂时不可用，请稍后重试';

export type StripeFormValue = string | number | boolean | null | undefined | StripeFormValue[] | { [key: string]: StripeFormValue };
export type StripeForm = Record<string, StripeFormValue>;

export interface StripeClient {
  get<T>(path: string, params?: StripeForm): Promise<T>;
  post<T>(path: string, params?: StripeForm, options?: { idempotencyKey?: string }): Promise<T>;
}

interface StripeFailureDetails {
  requestId?: string;
  endpoint?: string;
  type?: string;
  parameter?: string;
  reason?: 'first_order_only' | 'invalid_response_json';
}

export class StripeRequestError extends Error {
  constructor(
    public readonly status: number | null = null,
    public readonly providerCode: string | null = null,
    public readonly details: StripeFailureDetails = {},
    options?: ErrorOptions,
  ) {
    super(STRIPE_PUBLIC_ERROR, options);
    this.name = 'StripeRequestError';
  }
}

export function stripeErrorContext(error: unknown): Record<string, unknown> {
  if (!(error instanceof StripeRequestError)) return {};
  return {
    stripe_status: error.status,
    stripe_error_code: error.providerCode ?? undefined,
    stripe_request_id: error.details.requestId,
    stripe_endpoint: error.details.endpoint,
    stripe_error_type: error.details.type,
    stripe_parameter: error.details.parameter,
    stripe_reason: error.details.reason,
  };
}

function appendFormValue(form: URLSearchParams, key: string, value: StripeFormValue): void {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      const childKey = item !== null && typeof item === 'object' ? `${key}[${index}]` : `${key}[]`;
      appendFormValue(form, childKey, item);
    });
    return;
  }
  if (typeof value === 'object') {
    for (const [childKey, childValue] of Object.entries(value)) appendFormValue(form, `${key}[${childKey}]`, childValue);
    return;
  }
  form.append(key, String(value));
}

function encodeStripeForm(params: StripeForm): URLSearchParams {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) appendFormValue(form, key, value);
  return form;
}

function readProviderError(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object') return {};
  const error = (value as { error?: unknown }).error;
  return error && typeof error === 'object' ? error as Record<string, unknown> : {};
}

export function createStripeClient(options: {
  secretKey: string;
  apiVersion: string;
  fetch: typeof globalThis.fetch;
}): StripeClient {
  if (!options.secretKey.trim() || !options.apiVersion.trim()) throw new TypeError('Stripe client configuration is incomplete');

  async function request<T>(method: 'GET' | 'POST', path: string, params: StripeForm, idempotencyKey?: string): Promise<T> {
    if (!path.startsWith('/') || path.startsWith('//')) throw new TypeError('invalid Stripe API path');
    const encoded = encodeStripeForm(params);
    const url = new URL(`${STRIPE_API_BASE}${path}`);
    const headers = new Headers({
      Authorization: `Bearer ${options.secretKey}`,
      'Stripe-Version': options.apiVersion,
    });
    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
    };
    if (method === 'GET') {
      url.search = encoded.toString();
    } else {
      headers.set('Content-Type', 'application/x-www-form-urlencoded');
      if (idempotencyKey) headers.set('Idempotency-Key', idempotencyKey);
      init.body = encoded.toString();
    }

    let response: Response;
    try {
      response = await options.fetch.call(globalThis, url, init);
    } catch (error) {
      throw new StripeRequestError(null, null, { endpoint: path }, { cause: error });
    }

    const responseRequestId = response.headers.get('request-id');
    const details: StripeFailureDetails = {
      endpoint: path,
      ...(responseRequestId && /^req_[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*$/u.test(responseRequestId) ? { requestId: responseRequestId } : {}),
    };
    if (!response.ok) {
      let provider: Record<string, unknown>;
      try {
        provider = readProviderError(await response.json());
      } catch {
        throw new StripeRequestError(response.status, null, { ...details, reason: 'invalid_response_json' });
      }
      const providerCode = typeof provider.code === 'string' && /^[a-z0-9_]{1,80}$/iu.test(provider.code) ? provider.code : null;
      if (typeof provider.type === 'string' && /^[a-z0-9_]{1,80}$/iu.test(provider.type)) details.type = provider.type;
      if (typeof provider.param === 'string' && /^[a-z0-9_[\].-]{1,140}$/iu.test(provider.param)) details.parameter = provider.param;
      if (typeof provider.message === 'string'
        && /^This promotion code cannot be redeemed because the associated customer has prior transactions\.?$/iu.test(provider.message.trim())) {
        details.reason = 'first_order_only';
      }
      throw new StripeRequestError(response.status, providerCode, details);
    }

    try {
      return await response.json() as T;
    } catch {
      throw new StripeRequestError(response.status, null, { ...details, reason: 'invalid_response_json' });
    }
  }

  return {
    get: <T>(path: string, params: StripeForm = {}) => request<T>('GET', path, params),
    post: <T>(path: string, params: StripeForm = {}, requestOptions: { idempotencyKey?: string } = {}) =>
      request<T>('POST', path, params, requestOptions.idempotencyKey),
  };
}
