import { logError, recordMetric, type LogContext } from '../observability';

export interface ErrorEnvelope { error: { code: string; message: string; request_id: string; retryable?: boolean; action?: string } }
export interface ErrorResponseMetadata { retryable?: boolean; action?: string; }

const requestIds = new WeakMap<Request, string>();
const publicErrors = new WeakMap<Response, ErrorEnvelope['error']>();
const expectedUpstreamFailures = new WeakSet<Response>();

export function jsonError(code: string, message: string, status: number, requestId: string, metadata: ErrorResponseMetadata = {}): Response {
  const error = { code, message, request_id: requestId, ...(metadata.retryable === undefined ? {} : { retryable: metadata.retryable }), ...(metadata.action === undefined ? {} : { action: metadata.action }) };
  const response = new Response(JSON.stringify({ error } satisfies ErrorEnvelope), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-request-id': requestId },
  });
  publicErrors.set(response, error);
  return response;
}

export function requestId(request: Request): string {
  const ray = request.headers.get('cf-ray');
  if (ray && /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u.test(ray)) return ray;
  const knownId = requestIds.get(request);
  if (knownId) return knownId;
  const id = crypto.randomUUID();
  requestIds.set(request, id);
  return id;
}

function logRoute(path: string): string {
  return path.split('/').map((segment) => segment.length > 48 ? '[redacted]' : segment).join('/').slice(0, 320);
}

export function logRequestError(metric: string, error: unknown, request: Request, context: LogContext = {}): void {
  logError(metric, error, {
    ...context,
    route: logRoute(typeof context.route === 'string' ? context.route : new URL(request.url).pathname),
    method: request.method,
    request_id: requestId(request),
  });
}

export function markExpectedUpstreamFailure(response: Response): Response {
  expectedUpstreamFailures.add(response);
  return response;
}

export function recordRequestOutcome(request: Request, response: Response, startedAt: number, route: string): void {
  if (expectedUpstreamFailures.has(response)) return;
  const error = publicErrors.get(response);
  const bodyBytes = Number(request.headers.get('content-length'));
  recordMetric({
    requestId: requestId(request),
    route: logRoute(route),
    method: request.method,
    status: response.status,
    elapsedMs: Date.now() - startedAt,
    ...(bodyBytes > 0 && Number.isSafeInteger(bodyBytes) ? { bodyBytes } : {}),
    ...(error ? { errorCode: error.code, message: error.message, ...(error.retryable === undefined ? {} : { retryable: error.retryable }) } : {}),
  });
}

export function withRequestId(response: Response, id: string): Response {
  if (response.headers.get('x-request-id') === id) return response;
  try {
    response.headers.set('x-request-id', id);
    return response;
  } catch {
    // Immutable upstream responses need a new header guard. Keep WebSocket upgrades intact.
    if (response.status === 101) return response;
    const headers = new Headers(response.headers);
    headers.set('x-request-id', id);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}

export function statusForError(error: unknown): number { return typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number' ? error.status : 500; }
