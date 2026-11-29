import type { Hono } from 'hono';
import type { MarketRepository } from '../db/repository';
import { decodeHistoryCursor, SearchValidationError } from '../domain/search';
import { jsonError, requestId } from '../middleware/errors';

export function registerHistoryRoute(app: Hono<any>, repo: MarketRepository, cursorSecret?: string): void {
  app.get('/api/v1/market/items/:id/history', async (c) => {
    const itemId = Number(c.req.param('id'));
    const id = requestId(c.req.raw);
    if (!Number.isSafeInteger(itemId) || itemId <= 0) return jsonError('not_found', '找不到这个物品。请从搜索结果重新选择。', 404, id);
    const windowEnd = Date.now();
    const windowStart = windowEnd - 30 * 24 * 60 * 60 * 1000;
    const history = await repo.getItemMarketHistory?.(itemId, windowStart, windowEnd);
    if (!history) return jsonError('not_found', '这个物品暂无可查询的价格历史。', 404, id);
    return c.json(history, 200, { 'cache-control': 'public, max-age=30, s-maxage=30' });
  });

  app.get('/api/v1/market/listings/:id/history', async (c) => {
    const id = Number(c.req.param('id'));
    const cursor = c.req.query('cursor');
    const limitRaw = c.req.query('limit');
    const limit = limitRaw === undefined ? 20 : Number(limitRaw);
    const reference = requestId(c.req.raw);
    if (!Number.isSafeInteger(id) || id <= 0) return jsonError('not_found', '找不到这条摆摊记录。请从搜索结果重新打开。', 404, reference);
    if (!Number.isSafeInteger(limit) || limit < 1) return jsonError('bad_request', '每页至少要查询 1 条历史记录。请调整查询数量。', 400, reference);
    try {
      if (cursor !== undefined) decodeHistoryCursor(cursor, cursorSecret);
      const page = await repo.getListingHistory(id, Math.min(50, limit), cursor);
      if (!page) return jsonError('not_found', '找不到这条摆摊记录。请从搜索结果重新打开。', 404, reference);
      return c.json(page, 200, { 'cache-control': 'public, max-age=30, s-maxage=30' });
    } catch (error) {
      if (error instanceof SearchValidationError && error.message !== 'Invalid cursor secret') {
        return jsonError('bad_request', '历史记录的翻页位置已失效。请重新打开价格历史。', 400, reference);
      }
      throw error;
    }
  });
}
