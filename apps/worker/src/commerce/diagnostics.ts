import { logRequestError } from '../middleware/errors';
import { stripeErrorContext, StripeRequestError } from './stripe-client';

export interface CommerceSetupDiagnostic {
  reason: 'database_unavailable' | 'commerce_config_invalid' | 'auth_config_unavailable' | 'auth_disabled' | 'commerce_not_configured';
  invalidFields?: readonly string[];
}

function stripeFailure(error: unknown): StripeRequestError | undefined {
  let cause = error;
  for (let depth = 0; depth < 4 && cause instanceof Error; depth += 1) {
    if (cause instanceof StripeRequestError) return cause;
    cause = cause.cause;
  }
  return undefined;
}

export function logCommerceSetupUnavailable(
  request: Request,
  route: string,
  diagnostic?: CommerceSetupDiagnostic,
): void {
  logRequestError('commerce.setup_unavailable', new Error('Commerce route setup unavailable'), request, {
    route,
    reason: diagnostic?.reason ?? 'commerce_not_configured',
    ...(diagnostic?.invalidFields?.length ? { invalid_fields: diagnostic.invalidFields } : {}),
  });
}

export function logCommerceRequestFailure(request: Request, route: string, stage: string, error: unknown): void {
  logRequestError('commerce.request_failure', error, request, {
    route,
    failure_stage: stage,
    ...stripeErrorContext(stripeFailure(error)),
  });
}

// Request-local timings contain only fixed stage names and durations, never payment or user data.
export type QuoteTiming = (stage: string, elapsedMs: number) => void;

export async function measureQuoteStage<T>(timing: QuoteTiming | undefined, stage: string, work: () => Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    return await work();
  } finally {
    timing?.(stage, Math.max(0, Date.now() - started));
  }
}
