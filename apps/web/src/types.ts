export type OptionOperator = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte';
export type OptionValueKind = 'integer' | 'scaled_integer';
export type OptionValuePolicy = 'numeric' | 'flag';
export type OptionRepeatPolicy = 'same' | 'distinct';

export type OptionParamPolicy =
  | { mode: 'ignored'; filterable: false }
  | { mode: 'required_exact'; filterable: true; value?: number }
  | { mode: 'optional_exact'; filterable: true; value?: number };

export interface OptionDefinition {
  type: number;
  handle: string;
  labelZh: string;
  descriptionTemplate: string;
  valueKind: OptionValueKind;
  /** 'flag' options need no operator/value input (stored value is always 0). */
  valuePolicy: OptionValuePolicy;
  /** Sentinel slots are hidden from the picker and rejected as filters. */
  selectable: boolean;
  unit: string;
  scale: number;
  allowedOperators: OptionOperator[];
  paramPolicy: OptionParamPolicy;
  repeatPolicy: OptionRepeatPolicy;
  displayTemplate: string;
  searchTokens: string[];
}

export interface OptionDefinitionsResponse {
  version: string;
  options: OptionDefinition[];
}

export interface ItemAutocomplete {
  itemId: number;
  name: string;
  aliases: string[];
}

export interface ItemAutocompletePage {
  version: string;
  items: ItemAutocomplete[];
}

export interface ItemDescription {
  itemId: number;
  description: string;
}

export interface ItemDescriptionPage {
  version: string;
  descriptions: ItemDescription[];
}

export interface SearchOptionFilter {
  type: number;
  operator: OptionOperator;
  value: string;
  param?: number;
}

export type SearchScopeKey = 'name' | 'shop' | 'vendor';
export type SearchScopes = Record<SearchScopeKey, boolean>;
export type SearchQScopeValue = 'item' | 'shop' | 'vendor';

export interface SearchFilters {
  q?: string;
  q_scope?: SearchQScopeValue[];
  item_id?: number;
  item_ids?: number[];
  price_min?: number;
  price_max?: number;
  map?: string;
  shop_type?: 'buy' | 'sell';
  item_type?: string;
  item_category?: string;
  options?: SearchOptionFilter[];
  option_mode?: 'all' | 'any';
  limit: number;
  cursor?: string;
  sort: 'price_asc' | 'price_desc' | 'changed_desc';
}

export interface ListingSearchOption {
  type: number;
  value: number;
  param: number;
  display: string;
}

export interface ListingSearchResult {
  id: number;
  itemId: number;
  itemName?: string;
  price: number;
  quantity: number;
  mapName: string;
  vendorName: string;
  title: string;
  options: ListingSearchOption[];
  lastChangedAt: number;
  description?: string;
  x?: number;
  y?: number;
  itemIcon?: string;
}

export interface SearchPage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface HistoryPage {
  items: Array<{ id: number; observedAt: number; price: number; quantity: number; eventType: string }>;
  inferredSales?: Array<{ observedAt: number; soldQuantity: number; fromQuantity: number; toQuantity: number; reason: string }>;
  nextCursor: string | null;
}

export interface ItemMarketHistory {
  itemId: number;
  windowStart: number;
  windowEnd: number;
  currentListings: Array<{ listingId: number; price: number; quantity: number; vendorName: string; title: string; mapName: string; lastChangedAt: number }>;
  sales: Array<{ listingId: number; observedAt: number; price: number; soldQuantity: number; vendorName: string; title: string }>;
  events: Array<{ listingId: number; observedAt: number; price: number; quantity: number; eventType: string }>;
}

export interface MarketStatus {
  latestUpdatedAt: number | null;
}

export type GuestbookCategory = 'buy' | 'sell' | 'suggestion';
export interface GuestbookAuthor {
  userId: string;
  displayName: string;
  hasAvatar: boolean;
  avatarVersion: number;
  avatarUrl: string;
  permission_level: number;
}
export interface GuestbookReply {
  id: number;
  entryId: number;
  content: string;
  createdAt: number;
  editedAt: number | null;
  author: GuestbookAuthor;
}
export interface GuestbookEntry {
  id: number;
  category: GuestbookCategory;
  itemId: number | null;
  isZeny: boolean;
  contact: string | null;
  content: string;
  createdAt: number;
  expiresAt: number | null;
  isExpired: boolean;
  editedAt: number | null;
  author: GuestbookAuthor | null;
  replies: GuestbookReply[];
  /** 该留言下的回复总数。 */
  replyCount: number;
  /** 列表视图是否截断了回复；true 表示还有更多回复未返回。 */
  hasMoreReplies: boolean;
  /** 当前用户是否已回复过（null 表示请求未携带登录态）。 */
  hasReplied: boolean | null;
}
export interface GuestbookFilters {
  category?: GuestbookCategory;
  itemId?: number;
  q?: string;
  limit: number;
  cursor?: string;
}
export interface GuestbookSubmissionInput {
  category: GuestbookCategory;
  itemId?: number;
  isZeny?: boolean;
  content: string;
  duration?: '1d' | '3d' | '7d' | 'permanent';
}
export interface GuestbookPage {
  items: GuestbookEntry[];
  nextCursor: string | null;
}
export interface GuestbookDetail {
  item: GuestbookEntry;
}

export type LastroAccountState = 'online' | 'offline' | 'auth_failed';
/** 菜农监控台支持的游戏服务器 nid：3=三转，5=进阶二转，6=App 服。 */
export type LastroServerNid = 3 | 5 | 6;
export interface LastroAccountData {
  updatetime?: string;
  inminute?: string;
  name?: string;
  class?: number | string;
  base_level?: number | string;
  job_level?: number | string;
  hp?: number | string;
  max_hp?: number | string;
  sp?: number | string;
  max_sp?: number | string;
  bpower?: number | string;
  last_map?: string;
  autoattack?: number | string;
  autoloot?: number | string;
  base_exp?: number | string;
  nextbaseexp?: number | string;
  weight?: number | string;
  maxweight?: number | string;
  job_exp?: number | string;
  nextjobexp?: number | string;
  changebexp?: number | string;
  changejexp?: number | string;
  changelv?: number | string;
  changejoblv?: number | string;
}
export interface LastroAccountStatusResponse {
  state: LastroAccountState;
  data?: LastroAccountData;
}

/** 赛博化缘页光荣榜上的一位赞助者（字段均为公开信息）。 */
export interface SponsorHonorEntry {
  id: string;
  name: string;
  avatar: string;
  url: string;
  /** 累计赞助金额（元，两位小数字符串）。 */
  amount: string;
  lastPayAt: number | null;
  /** 光荣榜来源徽章：缺省视为爱发电（向后兼容旧前端缓存）。 */
  source?: 'afdian' | 'stripe';
}

/** GET /api/v1/sponsors 的响应：本月收入 + 累计光荣榜。 */
export interface SponsorSummary {
  /** Public Stripe payment link selected by the backend, optional for old API responses. */
  stripeDonateUrl?: string;
  month: string;
  monthLabel: string;
  monthIncome: string;
  monthOrderCount: number;
  supporterCount: number;
  supporters: SponsorHonorEntry[];
  generatedAt: number;
}
