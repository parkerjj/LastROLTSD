import type { ItemAutocomplete, ItemAutocompletePage, ItemDescription, ItemDescriptionPage, ListingSearchResult, SearchPage } from './types';

export const AUTOCOMPLETE_LIMIT = 20;
export const SEARCH_ITEM_ID_LIMIT = 50;

export function normalizeCatalogQuery(value: unknown): string {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase();
}

export function findCatalogMatches(
  items: readonly ItemAutocomplete[],
  query: string,
  limit = AUTOCOMPLETE_LIMIT,
): ItemAutocomplete[] {
  const normalized = normalizeCatalogQuery(query);
  if (!normalized) return [];
  const boundedLimit = Math.min(Math.max(0, Math.trunc(limit)), SEARCH_ITEM_ID_LIMIT);
  return items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => [item.name, ...item.aliases, String(item.itemId)].some((value) => normalizeCatalogQuery(value).includes(normalized)))
    .sort((left, right) => left.item.itemId - right.item.itemId || normalizeCatalogQuery(left.item.name).localeCompare(normalizeCatalogQuery(right.item.name)) || left.index - right.index)
    .slice(0, boundedLimit)
    .map(({ item }) => item);
}

export function createCatalogLoader(
  fetcher: typeof fetch = fetch,
  path = '/catalog/items.json',
): () => Promise<ItemAutocompletePage> {
  let pending: Promise<ItemAutocompletePage> | undefined;
  return () => {
    pending ??= fetcher(path).then(async (response) => {
      if (!response.ok) throw new Error('catalog unavailable');
      const payload = await response.json() as ItemAutocompletePage;
      if (!payload || !Array.isArray(payload.items)) throw new Error('catalog invalid');
      return payload;
    }).catch((error: unknown) => {
      pending = undefined;
      throw error;
    });
    return pending;
  };
}

export function createDescriptionLoader(
  fetcher: typeof fetch = fetch,
  path = '/catalog/itemsdescriptions.json',
): () => Promise<ItemDescriptionPage> {
  let pending: Promise<ItemDescriptionPage> | undefined;
  return () => {
    if (pending) return pending;
    pending = fetcher(path).then(async (response) => {
      if (!response.ok) throw new Error('item descriptions unavailable');
      const payload = await response.json() as Partial<ItemDescriptionPage> | null;
      if (!payload || typeof payload !== 'object' || !Array.isArray(payload.descriptions)) throw new Error('item descriptions invalid');
      if (payload.descriptions.some((item) => !item || !Number.isSafeInteger(item.itemId) || typeof item.description !== 'string')) throw new Error('item descriptions invalid');
      return { version: String(payload.version ?? ''), descriptions: payload.descriptions };
    }).catch((error) => {
      pending = undefined;
      throw error;
    });
    return pending;
  };
}

export function catalogItemIds(items: readonly ItemAutocomplete[], query: string): number[] {
  return findCatalogMatches(items, query, SEARCH_ITEM_ID_LIMIT).map((item) => item.itemId);
}

export interface ItemCategoryLeaf {
  code: string;
  nameZh: string;
  sortOrder: number;
}

export interface ItemType {
  code: string;
  nameZh: string;
  sortOrder: number;
  leaves: ItemCategoryLeaf[];
}

export interface ItemCategoryTree {
  version: string;
  taxonomy: ItemType[];
}

export function createCategoryTreeLoader(
  fetcher: typeof fetch = fetch,
  path = '/catalog/item-categories.json',
): () => Promise<ItemCategoryTree> {
  let pending: Promise<ItemCategoryTree> | undefined;
  return () => {
    pending ??= fetcher(path).then(async (response) => {
      if (!response.ok) throw new Error('category tree unavailable');
      const payload = await response.json() as ItemCategoryTree;
      if (!payload || !Array.isArray(payload.taxonomy)) throw new Error('category tree invalid');
      return payload;
    }).catch((error: unknown) => {
      pending = undefined;
      throw error;
    });
    return pending;
  };
}

export function hydrateSearchPage(
  page: SearchPage<ListingSearchResult>,
  items: readonly ItemAutocomplete[],
  descriptions: readonly ItemDescription[] = [],
): SearchPage<ListingSearchResult> {
  const names = new Map(items.map((item) => [item.itemId, item.name]));
  const descriptionMap = new Map(descriptions.map((item) => [item.itemId, item.description]));
  return {
    ...page,
    items: page.items.map((item) => {
      const name = names.get(item.itemId);
      const description = descriptionMap.get(item.itemId);
      if (name === undefined && description === undefined) return item;
      const currentDescription = String(item.description ?? '').trim();
      const hasUsableDescription = currentDescription !== '' && currentDescription !== '暂无详细描述';
      return { ...item, ...(String(item.itemName ?? '').trim() || name === undefined ? {} : { itemName: name }), ...(description === undefined || hasUsableDescription ? {} : { description }) };
    }),
  };
}
