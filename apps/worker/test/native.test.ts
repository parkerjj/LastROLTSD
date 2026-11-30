import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { registerNativeRoutes, resetNativeManifestCacheForTesting } from '../src/routes/native';

const LATEST_URL = 'https://client.ltsd.ro/native/latest.json';
const LINUX_URL = 'https://client.ltsd.ro/native/linux.json';
const ANDROID_URL = 'https://client.ltsd.ro/native/android.json';

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Native release routes', () => {
  beforeEach(() => resetNativeManifestCacheForTesting());

  it('serves the official manifests through same-origin cacheable endpoints', async () => {
    const latest = { version: '1.1035.261121', installers: { 'windows-x86_64': { url: 'https://client.ltsd.ro/native/windows.exe' } } };
    const linux = { version: '1.1035.261121', platforms: { 'linux-x86_64-deb': { url: 'https://client.ltsd.ro/native/linux.deb' } } };
    const android = {
      version: '1.1056.261130',
      url: 'https://client.ltsd.ro/native/1.1056.261130/LRO-Client-1.1056.261130-android-arm64.apk',
      size: 42_338_484,
    };
    const manifests = new Map<string, unknown>([[LATEST_URL, latest], [LINUX_URL, linux], [ANDROID_URL, android]]);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const payload = manifests.get(String(input));
      return Promise.resolve(payload ? jsonResponse(payload) : new Response(null, { status: 404 }));
    });
    try {
      const app = new Hono();
      registerNativeRoutes(app);

      const latestResponse = await app.request('/api/v1/native/latest');
      const linuxResponse = await app.request('/api/v1/native/linux');
      const androidResponse = await app.request('/api/v1/native/android');

      expect(latestResponse.status).toBe(200);
      expect(latestResponse.headers.get('cache-control')).toContain('s-maxage=1800');
      await expect(latestResponse.json()).resolves.toEqual(latest);
      expect(linuxResponse.status).toBe(200);
      await expect(linuxResponse.json()).resolves.toEqual(linux);
      expect(androidResponse.status).toBe(200);
      expect(androidResponse.headers.get('cache-control')).toContain('s-maxage=1800');
      await expect(androidResponse.json()).resolves.toEqual(android);
      expect(fetchMock).toHaveBeenCalledWith(LATEST_URL, expect.objectContaining({ cf: { cacheTtl: 30 } }));
      expect(fetchMock).toHaveBeenCalledWith(LINUX_URL, expect.objectContaining({ cf: { cacheTtl: 30 } }));
      expect(fetchMock).toHaveBeenCalledWith(ANDROID_URL, expect.objectContaining({ cf: { cacheTtl: 30 } }));
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('reuses the in-memory manifest cache', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ version: '1.1035.261121' }));
    try {
      const app = new Hono();
      registerNativeRoutes(app);

      await app.request('/api/v1/native/latest');
      await app.request('/api/v1/native/latest');

      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('returns 502 without caching an unavailable upstream response', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('boom', { status: 500 }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const app = new Hono();
      registerNativeRoutes(app);
      const response = await app.request('/api/v1/native/latest', { headers: { 'cf-ray': 'native-manifest' } });

      expect(response.status).toBe(502);
      expect(response.headers.get('cache-control')).toBe('no-store');
      await expect(response.json()).resolves.toEqual({ error: 'Native release manifest unavailable' });
      expect(errors.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
        expect.objectContaining({ metric: 'lastroweb.native_manifest_error', request_id: 'native-manifest' }),
      );
    } finally {
      errors.mockRestore();
      fetchMock.mockRestore();
    }
  });
});
