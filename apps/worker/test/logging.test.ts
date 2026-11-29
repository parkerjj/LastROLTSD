import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logError, logInfo, logWarn, recordMetric, recordUploadError, isErrorResponse } from '../src/observability';
import { createApp } from '../src/index';
import { jsonError, requestId } from '../src/middleware/errors';

describe('observability logging', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let randomSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99);
  });

  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    randomSpy.mockRestore();
  });

  describe('isErrorResponse', () => {
    it('treats both client rejections and server failures as failed responses', () => {
      expect(isErrorResponse(399)).toBe(false);
      expect(isErrorResponse(400)).toBe(true);
      expect(isErrorResponse(404)).toBe(true);
      expect(isErrorResponse(500)).toBe(true);
      expect(isErrorResponse(503)).toBe(true);
    });

    it('treats 2xx and 3xx as success responses', () => {
      expect(isErrorResponse(200)).toBe(false);
      expect(isErrorResponse(201)).toBe(false);
      expect(isErrorResponse(204)).toBe(false);
      expect(isErrorResponse(301)).toBe(false);
      expect(isErrorResponse(304)).toBe(false);
    });
  });

  describe('recordMetric — routine traffic is sampled', () => {
    it('emits nothing for a 200 response', () => {
      recordMetric({ requestId: 'req-200', route: '/api/v1/health', status: 200, elapsedMs: 12 });
      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('emits nothing for a 3xx redirect', () => {
      recordMetric({ requestId: 'req-304', route: '/api/v1/health', status: 304, elapsedMs: 4 });
      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('records a success selected by the 1% sampler', () => {
      randomSpy.mockReturnValue(0.005);
      recordMetric({ requestId: 'req-sample', route: '/api/health', status: 200, elapsedMs: 4 });
      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(logSpy.mock.calls[0]![0]))).toMatchObject({
        metric: 'lastroweb.request', request_id: 'req-sample', status: 200, level: 'info',
      });
    });
  });

  describe('recordMetric — error path emits structured error', () => {
    it('writes a single error line for a 500 with timestamp, level, metric, and context', () => {
      recordMetric({ requestId: 'req-500', route: '/api/v1/market/upload', status: 500, elapsedMs: 87, bodyBytes: 4096 });

      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();

      const line = errorSpy.mock.calls[0]![0] as string;
      const payload = JSON.parse(line);
      expect(payload).toMatchObject({
        metric: 'lastroweb.request',
        level: 'error',
        request_id: 'req-500',
        route: '/api/v1/market/upload',
        status: 500,
        elapsed_ms: 87,
        body_bytes: 4096,
        message: 'HTTP 500 on /api/v1/market/upload',
      });
      expect(typeof payload.timestamp).toBe('string');
      expect(payload.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
      expect(payload.stack).toBeUndefined();
    });

    it('records 4xx responses without applying the routine sampler', () => {
      recordMetric({ requestId: 'req-422', route: '/api/v1/market/upload', status: 422, elapsedMs: 3 });
      recordMetric({ requestId: 'missing-image', route: '/api/v1/assets/items/small/19142.gif', status: 404, elapsedMs: 1 });
      expect(errorSpy).toHaveBeenCalledTimes(2);
      expect(randomSpy).not.toHaveBeenCalled();
    });

    it('omits body_bytes when not provided', () => {
      recordMetric({ requestId: 'req', route: '/api/v1/health', status: 500, elapsedMs: 1 });
      const payload = JSON.parse(errorSpy.mock.calls[0]![0] as string);
      expect(payload.body_bytes).toBeUndefined();
    });
  });

  describe('logError — error event shape', () => {
    it('captures the error class, message, stack, and arbitrary context', () => {
      const error = new Error('database connection refused');
      error.name = 'MysqlDatabaseError';
      logError('lastroweb.test_error', error, { request_id: 'req-ctx', route: '/api/v1/market/search', stage: 'query' });

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(errorSpy.mock.calls[0]![0] as string);
      expect(payload).toMatchObject({
        metric: 'lastroweb.test_error',
        level: 'error',
        message: 'database connection refused',
        error_class: 'MysqlDatabaseError',
        request_id: 'req-ctx',
        route: '/api/v1/market/search',
        stage: 'query',
      });
      expect(payload.stack).toContain('MysqlDatabaseError');
      expect(payload.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('accepts a non-Error value without crashing', () => {
      logError('lastroweb.test_string', 'a plain string failure');
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(errorSpy.mock.calls[0]![0] as string);
      expect(payload.message).toBe('a plain string failure');
      expect(payload.error_class).toBe('StringError');
      expect(payload.stack).toBeUndefined();
    });

    it('keeps the original cause and redacts sensitive values in text and nested fields', () => {
      const cause = new TypeError('provider rejected Authorization: Bearer sample-credential for person@example.test');
      const error = new Error('request to https://example.test/reset?token=private-query-value failed', { cause });
      const detail: Record<string, unknown> = { password: 'private-password', records: 42n };
      detail.loop = detail;
      expect(() => logError('lastroweb.failure', error, { stage: 'provider', detail })).not.toThrow();
      const line = String(errorSpy.mock.calls[0]![0]);
      expect(line).not.toMatch(/sample-credential|person@example\.test|private-query-value|private-password/u);
      expect(JSON.parse(line)).toMatchObject({
        stage: 'provider', message: expect.stringContaining('/reset'), detail: { records: '42' },
        cause: { error_class: 'TypeError', stack: expect.stringContaining('logging.test.ts') },
      });
    });
  });

  describe('logWarn and logInfo', () => {
    it('records warnings even when routine events are sampled out', () => {
      logWarn('lastroweb.snapshot_dispatch_fallback', { source_id: 'src-1', snapshot_id: 'snap-1' });
      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('samples routine INFO events', () => {
      logInfo('lastroweb.snapshot_chunk', { source_id: 'src-1', processed: 42 });
      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
      randomSpy.mockReturnValue(0);
      logInfo('lastroweb.snapshot_chunk', { source_id: 'src-1', processed: 42 });
      expect(logSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('recordUploadError', () => {
    it('records client-side upload rejections', () => {
      recordUploadError({ requestId: 'bad-upload', status: 413, code: 'payload_too_large', message: 'too large', errorClass: 'LimitError' });
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });
    it('routes through logError with full context', () => {
      recordUploadError({
        requestId: 'req-up',
        status: 503,
        code: 'payload_too_large',
        message: 'Upload body exceeds configured limit',
        errorClass: 'LimitError',
        sourceId: 'src-upload',
        details: { stage: 'rate_limit', body_bytes: 524288, retryable: false },
      });

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(errorSpy.mock.calls[0]![0] as string);
      expect(payload).toMatchObject({
        metric: 'lastroweb.upload_error',
        level: 'error',
        request_id: 'req-up',
        status: 503,
        code: 'payload_too_large',
        message: 'Upload body exceeds configured limit',
        error_class: 'LimitError',
        source_id: 'src-upload',
        details: { stage: 'rate_limit', body_bytes: 524288, retryable: false },
      });
      expect(typeof payload.stack).toBe('string');
      expect(payload.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });
  });

  describe('end-to-end request logging', () => {
    it('logs queue handler failures even when ordinary jobs are sampled out', async () => {
      const worker = (await import('../src/index')).default;
      await expect(worker.queue({ messages: [] }, { ENVIRONMENT: 'test' })).rejects.toThrow('MySQL connection');
      expect(errorSpy.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(expect.objectContaining({
        metric: 'lastroweb.queue_failed', batch_size: 0, message: expect.stringContaining('MySQL connection'),
        stack: expect.stringContaining('index.ts'),
      }));
    });

    it('serves /api/health with 200 and produces zero log lines', async () => {
      const app = createApp({ ENVIRONMENT: 'test', BUILD_VERSION: 'test', MAX_BODY_BYTES: 512 * 1024 });
      const response = await app.request('/api/health');
      expect(response.status).toBe(200);
      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('serves /api/health through the raw Worker fetch entrypoint with 200 and zero log lines', async () => {
      const worker = (await import('../src/index')).default;
      const response = await worker.fetch(new Request('https://example.test/api/health'), { ENVIRONMENT: 'test', BUILD_VERSION: 'test', MAX_BODY_BYTES: 512 * 1024 });
      expect(response.status).toBe(200);
      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('correlates the API rejection body, header and Worker log without logging the query', async () => {
      const app = createApp({ ENVIRONMENT: 'test', BUILD_VERSION: 'test', MAX_BODY_BYTES: 512 * 1024 });
      app.post('/api/v1/failure-probe', (c) => jsonError('BAD_SELECTION', '请选择有效的项目。', 400, requestId(c.req.raw)));
      const response = await app.request('/api/v1/failure-probe?token=private-query-value', { method: 'POST' });
      const body = await response.json() as { error: { request_id: string; message: string } };
      const line = String(errorSpy.mock.calls[0]![0]);
      expect(body.error.request_id).toBe(response.headers.get('x-request-id'));
      expect(JSON.parse(line)).toMatchObject({
        request_id: body.error.request_id, route: '/api/v1/failure-probe', method: 'POST', status: 400,
        error_code: 'BAD_SELECTION', message: '请选择有效的项目。',
      });
      expect(line).not.toContain('private-query-value');
    });

    it('returns a localized safe response and logs the original unhandled route error', async () => {
      const app = createApp({ ENVIRONMENT: 'test', BUILD_VERSION: 'test', MAX_BODY_BYTES: 512 * 1024 });
      app.post('/api/v1/failure-probe', () => { throw new Error('unexpected probe exception'); });
      const response = await app.request('/api/v1/failure-probe', { method: 'POST' });
      expect(response.status).toBe(500);
      const body = await response.json() as { error: { request_id: string; message: string } };
      expect(body).toMatchObject({ error: { code: 'internal_error', request_id: response.headers.get('x-request-id') } });
      expect(body.error.message).toContain('刷新页面');
      expect(body.error.message).not.toContain('probe exception');
      const payloads = errorSpy.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(payloads).toContainEqual(expect.objectContaining({
        request_id: body.error.request_id, route: '/api/v1/failure-probe', method: 'POST',
        message: 'unexpected probe exception', stack: expect.stringContaining('logging.test.ts'),
      }));
    });

    it.each([
      ['/lastro/presence', { method: 'POST', body: JSON.stringify({ action: 'check', nid: 3, userid: 'fixture', user_pass: 'fixture' }) }],
      ['/making-cookie', { method: 'GET' }],
    ] as const)('keeps expected upstream failures from %s out of Worker logs', async (path, init) => {
      const upstream = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
      try {
        const app = createApp({ ENVIRONMENT: 'test', BUILD_VERSION: 'test', MAX_BODY_BYTES: 512 * 1024 });
        const response = await app.request(path, init);
        expect(upstream).toHaveBeenCalledOnce();
        expect(response.status).toBe(502);
        expect(response.headers.get('x-request-id')).toBeTruthy();
        expect(errorSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
        expect(logSpy).not.toHaveBeenCalled();
      } finally {
        upstream.mockRestore();
      }
    });

    it('returns a presence timeout when the LastRO response body times out', async () => {
      const body = new ReadableStream({
        start(controller) { controller.error(new DOMException('Upstream response timed out', 'TimeoutError')); },
      });
      const upstream = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));
      try {
        const app = createApp({ ENVIRONMENT: 'test', BUILD_VERSION: 'test', MAX_BODY_BYTES: 512 * 1024 });
        const response = await app.request('/lastro/presence', {
          method: 'POST', body: JSON.stringify({ action: 'check', nid: 3, userid: 'fixture', user_pass: 'fixture' }),
        });
        expect(response.status).toBe(504);
        await expect(response.json()).resolves.toMatchObject({ ok: false, error: 'upstream_timeout' });
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        upstream.mockRestore();
      }
    });
  });
});
