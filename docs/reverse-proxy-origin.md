# Dedicated VPS origin for ltsd.ro

The public `ltsd.ro` hostname remains a Cloudflare Worker Custom Domain until the
VPS reverse proxy is tested and the DNS cutover is explicitly scheduled.

## Topology

- Public user hostname: `https://ltsd.ro` (eventually a **DNS-only** A record to the VPS).
- VPS public IPv4: `206.237.9.56`. Nginx terminates TLS.
- VPS 回源走 IPv6（`2404:8c80:0:1009:4b3:14d8:d839:e30a`、`2404:8c80:0:1009:4d7:1164:1981:54a6`，由 DHCPv6 分配）。
  换 VPS 或地址变化时，要先更新 `apps/worker/src/network/trusted-proxy.ts` 里的地址并发布，再切换 Nginx。
- Worker origin hostname: `https://origin.ltsd.ro` (proxied Worker Custom Domain attached to `lastroweb-production`).
- **Do not point the origin domain back at the VPS**; this causes a proxy loop.

## Server-side shared secret

Generate a random lowercase 64-character hex secret *on the VPS*:

```sh
openssl rand -hex 32
```

Store it as a root-readable Nginx snippet, **outside the repository**,
for example `/etc/nginx/snippets/ltsd-proxy-secret.conf` with mode 600:

```nginx
proxy_set_header X-LTSD-Proxy-Secret "<64-hex-secret>";
```

Inside the existing `location /` that proxies `origin.ltsd.ro`:

```nginx
proxy_set_header X-LTSD-Client-IP $remote_addr;
proxy_set_header X-LTSD-Public-Host ltsd.ro;
include /etc/nginx/snippets/ltsd-proxy-secret.conf;
```

The Nginx `proxy_set_header` directives override arbitrary visitor-supplied
proxy headers. Ensure the VPS is **not** configured with a trusted external
`real_ip_header` that allows clients to spoof `$remote_addr`.

Configure the **same** secret via Workers secrets for the production environment:

```sh
npx wrangler secret put LTSD_PROXY_SHARED_SECRET --env production
```

Never set the secret as a plain `[vars]` value or commit it to git.

## Authentication model

The Worker accepts `X-LTSD-Client-IP` only when all are true:

1. Request hostname is `origin.ltsd.ro`.
2. Cloudflare's own `CF-Connecting-IP` equals one of the configured VPS IPs (IPv4 or IPv6).
3. `X-LTSD-Proxy-Secret` matches the secret binding.
4. `X-LTSD-Client-IP` is a single syntactically valid IPv4 or IPv6 address.

`origin.ltsd.ro` **不设来源限制**：反代 VPS 只是为了加速，直连 origin 没有额外风险，所以 Worker 不再对
`origin.ltsd.ro` 做“必须来自反代”的 403 拦截，也不需要为它配置 Cloudflare WAF 规则。
Linux 托管 VPS 上的 `ke-agent` 与托管子进程、GitHub Actions 的构建登记都直连 origin，各自用自己的凭据鉴权
（Ed25519 请求签名 / 实例令牌 / GitHub OIDC）。

这套信任模型只决定“客户端 IP 怎么取”（影响限速和活动记录）：

| 请求 | 客户端 IP |
| --- | --- |
| 经反代 VPS 且上面 4 项全部通过 | `X-LTSD-Client-IP`（访客真实地址） |
| 直连 `origin.ltsd.ro`（agent、CI、托管子进程等） | Cloudflare 的 `CF-Connecting-IP`；转发头一律不采信，访客伪造 `X-LTSD-*` 无效 |
| 来自反代 VPS 但校验没过（密钥不符、转发地址畸形等） | `unknown`（不会把 VPS 地址当访客，也不会让所有用户共用 VPS 的桶） |
| 直接访问 `ltsd.ro` | Cloudflare 的访客 IP 与 `request.cf` |

## Geolocation

Cloudflare `request.cf.country/city/asn` reflects **the VPS** when requests
arrive through the proxy, not the end-user. For trusted proxy traffic this code
intentionally stores **null** geo values unless Nginx explicitly supplies
GeoIP-derived metadata through these optional headers:

- `X-LTSD-Client-Country` (ISO alpha-2)
- `X-LTSD-Client-Region`, `X-LTSD-Client-City`
- `X-LTSD-Client-Latitude`, `X-LTSD-Client-Longitude`
- `X-LTSD-Client-ASN`, `X-LTSD-Client-AS-Org`

Nginx does **not** emit these by default. They require a maintained, trusted
GeoIP database (e.g. MaxMind GeoLite2) installed on the VPS. Until that
database is configured, make sure Nginx overwrites (does not forward) all of
the above headers, **even if the browser sends them**:

```nginx
proxy_set_header X-LTSD-Client-Country "";
proxy_set_header X-LTSD-Client-Region "";
proxy_set_header X-LTSD-Client-City "";
proxy_set_header X-LTSD-Client-Latitude "";
proxy_set_header X-LTSD-Client-Longitude "";
proxy_set_header X-LTSD-Client-ASN "";
proxy_set_header X-LTSD-Client-AS-Org "";
```

Additionally the Worker deliberately ignores these headers until the binding
`LTSD_PROXY_GEO_ENABLED` is set to `true`. The GitHub production deployment workflow
passes this setting from the production Environment variable
`LTSD_PROXY_GEO_ENABLED` (default `false`) in both the rotation-barrier and
final deploy stages. After configuring and testing GeoIP on the VPS, set the
GitHub Environment variable to `true` and redeploy to activate it. Leave it **unset** for the initial
proxy cutover. Enable it only after installing a maintained GeoIP database
and configuring all Nginx GeoIP fields as server-derived values. Do not
synthesize them from the VPS's own Cloudflare location or trust visitor headers.

## 接口限速

VPS 的 Nginx 对部分公开接口按来源限速。规则、参数和撤销方法只保存在 VPS 上（`/etc/nginx/conf.d/`），不写进本仓库。

## Before DNS cutover

Test via `curl --resolve ltsd.ro:443:206.237.9.56 https://ltsd.ro/`.
Verify KE device-code limits on two separate end-user IPs, login/CSRF cookies,
Stripe webhooks, downloads, static assets, and host-based redirects.
Make sure the origin Custom Domain remains attached across deployments.
