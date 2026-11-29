import { mysqlErrorContext } from './db/mysql-error-context';
import { stripeErrorContext } from './commerce/stripe-client';

type LogLevel = 'info' | 'warn' | 'error';
const ROUTINE_LOG_SAMPLE_RATE = 0.01;
const REDACTED = '[redacted]';

export interface LogContext {
  readonly [key: string]: unknown;
}

function sampleRoutineLog(): boolean {
  return Math.random() < ROUTINE_LOG_SAMPLE_RATE;
}

function safeText(value: string, limit = 1_024): string {
  return value.slice(0, limit * 2)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/@]+@)?([^\s?#"'<>]+)(?:[?#][^\s"'<>]*)?/giu, '$1$2')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/giu, REDACTED)
    .replace(/\b(?:sk_(?:live|test)_|rk_(?:live|test)_|whsec_|(?:cs|pi|seti)_(?:live|test)_|ke_dev_)[A-Za-z0-9_-]+/gu, REDACTED)
    .replace(/\b(authorization|(?:set-)?cookie)\s*[:=][^\r\n]*/giu, '$1=[redacted]')
    .replace(/\b([\w.-]*(?:api[_-]?key|pass(?:word|phrase)|user[_-]?pass|secret|token|csrf))["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&}]+)/giu, '$1=[redacted]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, REDACTED)
    .slice(0, limit);
}

function privateField(key: string): boolean {
  const name = key.replace(/([a-z0-9])([A-Z])/gu, '$1_$2').toLowerCase();
  return /^(?:raw(?:_.*)?|(?:request_|response_)?(?:body|headers|payload)|sql|query|parameters|credentials)$/u.test(name)
    || /(?:^|_)(?:authorization|cookie|password|passphrase|user_pass|secret|token|api_key|email)(?:_|$)/u.test(name);
}

function safeValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return safeText(value, 2_048);
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (!value || typeof value !== 'object' || depth >= 4) return undefined;
  if (Array.isArray(value)) return value.slice(0, 16).map((item: unknown) => safeValue(item, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 32).map(([key, item]) => [
    key, privateField(key) ? REDACTED : safeValue(item, depth + 1),
  ]));
}

function serializeError(error: unknown, depth = 0): LogContext {
  if (error instanceof Error) {
    const name = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/u.test(error.name) ? error.name : 'Error';
    // JSON and other parsers can include unstructured input excerpts in their exceptions.
    const message = error instanceof SyntaxError ? 'Input or response parsing failed' : safeText(error.message);
    const frames = error.stack?.split('\n').filter((line) => /^\s+at /u.test(line)).slice(0, 10);
    const code = (error as Error & { code?: unknown }).code;
    return {
      message,
      error_class: name,
      ...(typeof code === 'string' && /^[A-Za-z0-9_]{1,80}$/u.test(code) ? { error_code: code } : {}),
      ...(frames?.length ? { stack: safeText([name + ': ' + message, ...frames].join('\n'), 2_048) } : {}),
      ...mysqlErrorContext(error),
      ...stripeErrorContext(error),
      ...(error.cause !== undefined && depth < 3 ? { cause: serializeError(error.cause, depth + 1) } : {}),
    };
  }
  if (typeof error === 'string') return { message: safeText(error), error_class: 'StringError' };
  return {
    message: 'Unexpected failure',
    error_class: error == null ? 'UnknownError' : 'NonErrorRejection',
  };
}

function emit(level: LogLevel, payload: LogContext): void {
  const enriched = { ...payload, level, timestamp: new Date().toISOString() };
  const line = JSON.stringify(enriched);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

export function logError(metric: string, error: unknown, context: LogContext = {}): void {
  try {
    const info = serializeError(error);
    emit('error', safeValue({ metric, ...info, ...context }) as LogContext);
  } catch {
    emit('error', { metric, message: 'Failure diagnostics could not be serialized' });
  }
}

export function logWarn(metric: string, context: LogContext = {}): void {
  emit('warn', safeValue({ metric, ...context }) as LogContext);
}

export function logInfo(metric: string, context: LogContext = {}): void {
  if (sampleRoutineLog()) emit('info', safeValue({ metric, ...context }) as LogContext);
}

export function isErrorResponse(status: number): boolean {
  return status >= 400;
}

export interface MetricEvent {
  requestId: string;
  route: string;
  status: number;
  elapsedMs: number;
  bodyBytes?: number;
  counts?: Record<string, number>;
  errorClass?: string;
  method?: string;
  errorCode?: string;
  message?: string;
  retryable?: boolean;
}

export interface UploadErrorEvent {
  requestId: string;
  status: number;
  code: string;
  message: string;
  errorClass: string;
  sourceId?: string;
  details?: Record<string, unknown>;
  error?: unknown;
  route?: string;
  method?: string;
}

export function recordMetric(event: MetricEvent): void {
  const failed = isErrorResponse(event.status);
  if (!failed && !sampleRoutineLog()) return;
  emit(failed ? 'error' : 'info', safeValue({
    metric: 'lastroweb.request',
    request_id: event.requestId,
    route: event.route,
    ...(event.method ? { method: event.method } : {}),
    status: event.status,
    elapsed_ms: Math.round(event.elapsedMs),
    ...(event.bodyBytes !== undefined && Number.isFinite(event.bodyBytes) && event.bodyBytes > 0 ? { body_bytes: event.bodyBytes } : {}),
    ...(event.counts ? { counts: event.counts } : {}),
    ...(event.errorClass ? { error_class: event.errorClass } : {}),
    ...(event.errorCode ? { error_code: event.errorCode } : {}),
    ...(event.retryable === undefined ? {} : { retryable: event.retryable }),
    ...(failed ? { message: event.message ?? `HTTP ${event.status} on ${event.route}` } : {}),
  }) as LogContext);
}

export function recordUploadError(event: UploadErrorEvent): void {
  if (!isErrorResponse(event.status)) return;
  logError('lastroweb.upload_error', event.error ?? new Error(event.message), {
    request_id: event.requestId,
    route: event.route ?? '/api/v1/market/upload',
    method: event.method ?? 'POST',
    status: event.status,
    code: event.code,
    ...(event.error === undefined ? { error_class: event.errorClass } : { public_message: event.message }),
    ...(event.sourceId ? { source_id: event.sourceId } : {}),
    ...(event.details ? { details: event.details } : {}),
  });
}
