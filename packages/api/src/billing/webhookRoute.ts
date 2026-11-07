import type { RequestHandler } from 'express';

/** The webhook path must receive the exact bytes Toss signed, so every global body parser skips
 *  it and the webhook route installs its own raw parser. Same deferral shape as the RUM proxy's
 *  `excludeRumBodyParser`. */
export const BILLING_WEBHOOK_PATH = '/api/billing/webhook';

export function excludeBillingWebhookBodyParser(parser: RequestHandler): RequestHandler {
  return (req, res, next) => {
    if (req.path === BILLING_WEBHOOK_PATH) {
      next();
      return;
    }
    parser(req, res, next);
  };
}

export interface TossWebhookData {
  paymentKey?: string;
  orderId?: string;
  status?: string;
  eventType?: string;
  totalAmount?: number;
  canceledAmount?: number;
  /** Toss v2 per-event unique id; repeated on redelivery, the dedupe key. */
  eventId?: string;
}

export type TossWebhookEvent = {
  eventType?: string;
  createdAt?: string;
  data?: TossWebhookData;
};

/**
 * Parses a webhook body only after its signature verified. Anything that is not the documented
 * `{ eventType, data }` envelope yields null so an unexpected payload cannot drive a transition.
 * `eventId` is Toss's per-event unique id (present on v2 events); older payloads fall back to
 * `eventType.paymentKey.status` as the dedupe key, which is stable across retries of one state.
 */
export function parseTossWebhookEvent(
  body: unknown,
): (TossWebhookEvent & { eventId: string }) | null {
  if (typeof body !== 'object' || body === null) {
    return null;
  }
  const event = body as TossWebhookEvent;
  const data = event.data;
  if (!data || typeof data !== 'object') {
    return null;
  }
  const eventType = event.eventType ?? data.eventType;
  if (typeof eventType !== 'string') {
    return null;
  }
  const explicitId = data.eventId;
  const eventId =
    typeof explicitId === 'string' && explicitId.length > 0
      ? explicitId
      : [eventType, data.paymentKey ?? '', data.status ?? ''].join('.');
  return { ...event, eventType, eventId };
}
