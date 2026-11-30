import type { StripeClient } from './stripe-client';
import { StripeRequestError, type StripeForm } from './stripe-client';
import { groupStripeCommerceLines, MAX_STRIPE_CHECKOUT_LINE_ITEMS } from './line-items';
import type { CommerceProductKey } from '@lastroweb/commerce';
import { measureQuoteStage, type QuoteTiming } from './diagnostics';

export interface StripePreviewItem {
  productKey: CommerceProductKey;
  productId: string;
  description: string;
  rawUnitAmountCents: number;
  tierUnitAmountCents: number;
  durationMs: string;
  quantity: number;
}

export interface PromotionPreview {
  promotionCodeId: string;
  couponId: string;
  subtotalCents: number;
  totalCents: number;
  discountCents: number;
  currency: 'cny';
}

interface StripePromotionCode {
  id?: unknown;
  code?: unknown;
  active?: unknown;
  customer?: unknown;
  coupon?: unknown;
  promotion?: unknown;
}

interface StripePromotion {
  type?: unknown;
  coupon?: unknown;
}

interface StripeCoupon {
  id?: unknown;
  valid?: unknown;
}

interface StripeInvoicePreview {
  currency?: unknown;
  subtotal?: unknown;
  total?: unknown;
}

export class PromotionCodeError extends Error {
  constructor(public readonly reason: 'invalid' | 'first_order_only' = 'invalid', options?: ErrorOptions) {
    super(reason === 'first_order_only' ? '优惠码仅限首单' : '优惠码无效或不适用于此订单', options);
    this.name = 'PromotionCodeError';
  }
}

function objectId(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return null;
  const id = (value as { id?: unknown }).id;
  return typeof id === 'string' ? id : null;
}

function customerId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return objectId(value);
}

function safeAmount(value: unknown): number | null {
  const amount = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(amount) && amount >= 0 ? amount : null;
}

function matchesCode(code: StripePromotionCode, requestedCode: string, expectedCustomerId: string): boolean {
  if (code.active !== true || typeof code.code !== 'string' || code.code.toLowerCase() !== requestedCode.toLowerCase()) return false;
  const restrictedCustomer = customerId(code.customer);
  return restrictedCustomer === null || restrictedCustomer === expectedCustomerId;
}

function selectPromotion(codes: readonly StripePromotionCode[], requestedCode: string, customerIdValue: string): { id: string; couponId: string } {
  const candidates = codes.filter((code) => matchesCode(code, requestedCode, customerIdValue));
  candidates.sort((left, right) => Number(customerId(right.customer) === customerIdValue) - Number(customerId(left.customer) === customerIdValue));
  for (const candidate of candidates) {
    const promotionCodeId = objectId(candidate.id);
    const promotion = candidate.promotion && typeof candidate.promotion === 'object' ? candidate.promotion as StripePromotion : null;
    const coupon = promotion?.type === 'coupon' ? promotion.coupon : candidate.coupon;
    const couponId = objectId(coupon);
    if (!promotionCodeId || !couponId) continue;
    const expandedCoupon = coupon && typeof coupon === 'object' ? coupon as StripeCoupon : null;
    if (expandedCoupon?.valid === false) continue;
    return { id: promotionCodeId, couponId };
  }
  throw new PromotionCodeError();
}

export async function previewPromotion(
  input: {
    customerId: string | (() => Promise<string>);
    timing?: QuoteTiming;
    items: readonly StripePreviewItem[];
    promotionCode: string;
  },
  stripe: StripeClient,
): Promise<PromotionPreview> {
  const customerSource = input.customerId;
  const promotionCode = input.promotionCode.trim();
  if ((typeof customerSource === 'string' && !/^cus_[A-Za-z0-9]+$/u.test(customerSource.trim())) || promotionCode.length < 1 || promotionCode.length > 100 || input.items.length < 1 || input.items.length > 1000) {
    throw new PromotionCodeError();
  }
  let expectedSubtotalCents = 0n;
  let selectedUnitCount = 0;
  for (const item of input.items) {
    if ((item.productKey !== 'slots' && item.productKey !== 'module:standalone' && item.productKey !== 'module:hosting')
      || !/^prod_[A-Za-z0-9]+$/u.test(item.productId) || !item.description.trim() || item.description.length > 500
      || !Number.isSafeInteger(item.rawUnitAmountCents) || item.rawUnitAmountCents <= 0
      || !Number.isSafeInteger(item.tierUnitAmountCents) || item.tierUnitAmountCents <= 0 || item.tierUnitAmountCents > item.rawUnitAmountCents
      || !/^[1-9]\d{0,15}$/u.test(item.durationMs) || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 1000) {
      throw new PromotionCodeError();
    }
    selectedUnitCount += item.quantity;
    expectedSubtotalCents += BigInt(item.rawUnitAmountCents) * BigInt(item.quantity);
    if (selectedUnitCount > 1000 || expectedSubtotalCents > BigInt(Number.MAX_SAFE_INTEGER)) throw new PromotionCodeError();
  }
  let groupedItems: ReturnType<typeof groupStripeCommerceLines>;
  try {
    groupedItems = groupStripeCommerceLines(input.items);
  } catch {
    throw new PromotionCodeError();
  }
  if (groupedItems.length > MAX_STRIPE_CHECKOUT_LINE_ITEMS) throw new PromotionCodeError();

  // The lookup does not depend on the customer. Resolve both concurrently; customer-specific
  // eligibility and the authoritative invoice preview still run after both finish.
  const [lookup, customerResult] = await Promise.allSettled([
    measureQuoteStage(input.timing, 'stripe_promotion_lookup', () => stripe.get<{ data?: StripePromotionCode[] }>('/promotion_codes', {
      active: true,
      code: promotionCode,
      limit: 100,
    })),
    typeof customerSource === 'string' ? Promise.resolve(customerSource) : Promise.resolve().then(customerSource),
  ]);
  // Await both operations, including failures, so no customer write or timing is left
  // running after the request returns. Prefer the account/customer failure as before.
  if (customerResult.status === 'rejected') throw customerResult.reason;
  if (lookup.status === 'rejected') throw lookup.reason;
  const response = lookup.value;
  const customer = customerResult.value.trim();
  if (!/^cus_[A-Za-z0-9]+$/u.test(customer)) throw new PromotionCodeError();
  const promotion = selectPromotion(Array.isArray(response.data) ? response.data : [], promotionCode, customer);
  // Keep the exact grouping key that the eventual Checkout must use; this keeps Stripe's discount rounding identical.
  const invoiceItems: StripeForm[] = groupedItems.map((item) => ({
    description: item.description,
    discountable: true,
    price_data: {
      currency: 'cny',
      product: item.productId,
      unit_amount: item.rawUnitAmountCents,
    },
    quantity: item.quantity,
  }));

  let preview: StripeInvoicePreview;
  try {
    preview = await measureQuoteStage(input.timing, 'stripe_invoice_preview', () => stripe.post<StripeInvoicePreview>('/invoices/create_preview', {
      customer,
      currency: 'cny',
      automatic_tax: { enabled: false },
      invoice_items: invoiceItems,
      discounts: [{ promotion_code: promotion.id }],
    }));
  } catch (error) {
    if (error instanceof StripeRequestError && error.status === 400) {
      // Stripe can report eligibility failures with only a message and no error code.
      if (error.details.reason === 'first_order_only') {
        throw new PromotionCodeError('first_order_only', { cause: error });
      }
      if (error.providerCode && /(?:coupon|promotion|discount)/iu.test(error.providerCode)) {
        throw new PromotionCodeError('invalid', { cause: error });
      }
    }
    throw error;
  }

  const subtotalCents = safeAmount(preview.subtotal);
  const totalCents = safeAmount(preview.total);
  if (preview.currency !== 'cny' || subtotalCents === null || totalCents === null || BigInt(subtotalCents) !== expectedSubtotalCents || totalCents > subtotalCents || subtotalCents === 0 || totalCents === subtotalCents) {
    throw new PromotionCodeError();
  }

  return {
    promotionCodeId: promotion.id,
    couponId: promotion.couponId,
    subtotalCents,
    totalCents,
    discountCents: subtotalCents - totalCents,
    currency: 'cny',
  };
}
