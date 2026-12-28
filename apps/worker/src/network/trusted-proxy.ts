import { isIP } from 'node:net';

// Only this dedicated Worker Custom Domain is used by the VPS as an upstream.
// Never accept proxy identity headers on the public ltsd.ro route.
export const LTSD_PROXY_HOST = 'origin.ltsd.ro';
// 反代 VPS 的全部出口地址：回源可能走 IPv4 或任一 IPv6（DHCPv6 分配了两个）。必须逐个列出，同网段还有别的机器。
const LTSD_PROXY_IPS: readonly string[] = [
  '206.237.9.56',
  '2404:8c80:0:1009:4b3:14d8:d839:e30a',
  '2404:8c80:0:1009:4d7:1164:1981:54a6',
];

export interface TrustedProxyClient {
  ip: string;
}

export function isProxyOriginRequest(request: Request): boolean {
  try {
    return new URL(request.url).hostname.toLowerCase() === LTSD_PROXY_HOST;
  } catch {
    return false;
  }
}

export function isFromProxyVps(request: Request): boolean {
  return LTSD_PROXY_IPS.includes(request.headers.get('cf-connecting-ip')?.trim() ?? '');
}

// Compare fixed-length random tokens without stopping on the first mismatched byte.
function tokenMatches(expected: string, received: string | null): boolean {
  if (!/^[a-f0-9]{64}$/u.test(expected) || received === null || received.length !== expected.length) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i += 1) {
    difference |= expected.charCodeAt(i) ^ received.charCodeAt(i);
  }
  return difference === 0;
}

/**
 * Only Cloudflare's verified connecting IP and a server-side secret can
 * authenticate the Nginx-supplied client address. A public client can forge
 * X-Forwarded-For and X-LTSD-* headers; neither alone is trustworthy.
 */
export function trustedProxyClient(
  request: Request,
  environment: string,
  proxySecret?: string,
): TrustedProxyClient | null {
  if (environment !== 'production' || !isProxyOriginRequest(request)) return null;
  if (!isFromProxyVps(request)) return null;
  if (!tokenMatches(proxySecret ?? '', request.headers.get('x-ltsd-proxy-secret'))) return null;
  const ip = request.headers.get('x-ltsd-client-ip')?.trim();
  if (!ip || ip.length > 64 || ip.includes('%') || isIP(ip) === 0) return null;
  return { ip };
}
