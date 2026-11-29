import type { Hono } from 'hono';
import { parseSearchParams, SearchValidationError, SEARCH_INDEX_VERSION } from '../domain/search';
import type { MarketRepository } from '../db/repository';
import { withQueryCacheHeaders } from '../middleware/cache';
import { jsonError, requestId } from '../middleware/errors';

// Optional legacy resolver. Production resolves item names inside MySQL.
export type CatalogItemResolver = (query: string) => Promise<number[]>;

export function registerSearchRoute(app: Hono<any>, repo: MarketRepository, cursorSecret?: string, resolveItemIds?: CatalogItemResolver): void {
  app.get('/api/v1/market/search', (c) => searchResponse(c.req.raw, repo, cursorSecret, true, resolveItemIds));
}

function searchValidationMessage(reason: string): string {
  if (reason.startsWith('Invalid cursor')) return '这页搜索结果已失效。请重新搜索，再往后翻页。';
  if (reason === 'q is too long') return '搜索词最多 80 个字符。请缩短关键词后重新搜索。';
  if (/price/u.test(reason)) return '价格筛选不符合要求。请输入有效数字，并确认最低价不高于最高价。';
  if (/option/u.test(reason)) return '所选词条、比较方式或数值无效。请检查词条筛选项后重新搜索。';
  if (/sort/u.test(reason)) return '所选排序方式已不可用。请重新选择排序方式。';
  if (/q_scope|shop_type|item_id|include_stale/u.test(reason)) return '所选搜索范围或筛选条件已不可用。请重新选择筛选项后搜索。';
  return '搜索条件无法使用。请检查筛选项，或清空筛选后重新搜索。';
}

export async function searchResponse(request: Request, repo: MarketRepository, cursorSecret?: string, verifyCursor = true, resolveItemIds?: CatalogItemResolver): Promise<Response> {
  try {
    const [catalogVersion, definitions] = await Promise.all([repo.getCatalogVersion(), repo.getOptionDefinitions()]);
    const url = new URL(request.url);
    const rawScope = url.searchParams.get('q_scope');
    const rawQuery = url.searchParams.get('q');
    const rawScopes = rawScope ? rawScope.split(',').map((value) => value.trim()).filter(Boolean) : [];
    // 物品名→ID 解析：all 或开启 item 范围时执行（规则与 web 端图鉴一致）；纯 shop/vendor 无需解析。
    const resolvesItems = rawQuery && (rawScopes.length === 0 || rawScopes.includes('all') || rawScopes.includes('item'));
    const resolvedItemIds = resolvesItems && resolveItemIds ? await resolveItemIds(rawQuery!) : undefined;
    const filters = parseSearchParams(url, { ...(cursorSecret === undefined ? {} : { cursorSecret }), verifyCursor, catalogVersion, optionVersion: definitions.version, searchIndexVersion: SEARCH_INDEX_VERSION, ...(resolvedItemIds?.length ? { resolvedItemIds } : {}) });
    // Only a supplied resolver can confirm an empty catalog match; production uses SQL.
    if (resolveItemIds && filters.q && filters.q_scope?.length === 1 && filters.q_scope[0] === 'item' && filters.item_id === undefined && !(filters.item_ids?.length)) {
      return withQueryCacheHeaders(Response.json({ items: [], nextCursor: null }), 'search');
    }
    const page = await repo.searchListings(filters);
    return withQueryCacheHeaders(Response.json(page), 'search');
  } catch (error) {
    if (!(error instanceof SearchValidationError) || error.message === 'Invalid cursor secret') throw error;
    return jsonError('bad_request', searchValidationMessage(error.message), 400, requestId(request));
  }
}
