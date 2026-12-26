import type { Hono } from 'hono';
import { markExpectedUpstreamFailure } from '../middleware/errors';

const RMS_ORIGIN = 'https://file5s.ratemyserver.net';
const ASSET_PREFIX = '/api/v1/assets/';
const RMS_CACHE_BUSTER = 'v3';

function safeAssetPath(path: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return null;
  }
  const normalized = decoded.replace(/^\/+|\/+$/gu, '');
  if (!normalized || normalized.includes('..') || normalized.includes('\\') || normalized.includes('//')) return null;
  if (!/^[A-Za-z0-9._~!$&'()*+,;=:@%/-]+$/u.test(normalized)) return null;
  return normalized;
}

export function registerAssetRoute(app: Hono<any>): void {
  const upstreamFailure = (status: 404 | 502): Response =>
    markExpectedUpstreamFailure(new Response(null, {
      status,
      // 上游确认没有这张图：短期缓存，避免每次展示都回源；上游故障随时可能恢复，不缓存。
      headers: { 'cache-control': status === 404 ? 'public, max-age=3600, s-maxage=86400' : 'no-store' },
    }));
  app.get('/api/v1/assets/*', async (c) => {
    const assetPath = safeAssetPath(c.req.path.slice(ASSET_PREFIX.length));
    if (!assetPath) return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });

    let upstream: Response;
    try {
      upstream = await fetch(`${RMS_ORIGIN}/${assetPath}?lastroweb=${RMS_CACHE_BUSTER}`, {
        cf: { cacheTtl: 0 },
        headers: {
          accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
          referer: 'https://ratemyserver.net/',
          'user-agent': 'LastROWeb/1.0 (+https://lastro.cn/)',
        },
      });
    } catch {
      return upstreamFailure(502);
    }
    if (!upstream.ok || !upstream.body) return upstreamFailure(upstream.status === 404 ? 404 : 502);

    const headers = new Headers();
    headers.set('cache-control', 'public, max-age=86400, s-maxage=604800');
    headers.set('content-type', upstream.headers.get('content-type') || 'image/gif');
    headers.set('x-content-type-options', 'nosniff');
    return new Response(upstream.body, { status: 200, headers });
  });
}
