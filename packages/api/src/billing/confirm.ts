import { createGrantCredits, type CreditableOrder } from './credits';
import { isTerminalRejection, type TossClient } from './toss';
import { isSubscriptionOrderId } from './ids';

/** Server-owned price table entry: an order is created only from a known plan, and the client
 *  never supplies an amount. Plans come from `librechat.yaml` (`billing.plans`). */
export interface BillingPlan {
  planId: string;
  kind: 'topup' | 'subscription';
  amountKrw: number;
  credits: number;
  /** Renewal period of a subscription plan. */
  periodDays?: number;
}

/** Resolves a requested plan id to its server-side price, or null when unknown/disabled. */
export type PlanResolver = (planId: string) => BillingPlan | null;

/** Builds a resolver over the configured plan list; enabled=false resolves everything to null so
 *  a disabled deployment cannot mint orders even if its routes stay mounted. */
export function createPlanResolver(
  plans: BillingPlan[] | undefined,
  enabled: boolean,
): PlanResolver {
  const byId = new Map((plans ?? []).map((plan) => [plan.planId, plan]));
  return (planId: string) => (enabled ? (byId.get(planId) ?? null) : null);
}

/** The order view the confirm flow reads; mirrors data-schemas' BillingOrderRecord narrowed to
 *  what this module needs, so no Mongoose type crosses the boundary. */
export interface OrderView extends CreditableOrder {
  paymentKey?: string | null;
}

export type ConfirmOutcome =
  | { ok: true; status: 'credited' }
  | { ok: true; status: 'already_credited' }
  | { ok: false; code: 'order_not_found' }
  | { ok: false; code: 'order_not_owned' }
  | { ok: false; code: 'payment_not_confirmable'; tossStatus?: string }
  | { ok: false; code: 'payment_rejected'; tossCode?: TossClientRejection }
  | { ok: false; code: 'toss_unavailable' };

type TossClientRejection = 'rejected' | 'not_found' | 'unauthorized' | 'malformed_response';

export interface ConfirmDependencies {
  toss: Pick<TossClient, 'confirmPayment'>;
  findOrderByOrderId: (orderId: string) => Promise<OrderView | null>;
  /** `pending → confirmed` with the payment key; must be idempotent for an already-confirmed row. */
  markConfirmed: (orderId: string, paymentKey: string) => Promise<OrderView | null>;
  markFailed: (orderId: string, failureCode: string) => Promise<unknown>;
  grantCredits: ReturnType<typeof createGrantCredits>;
}

/**
 * The payment→credits pipeline. Trusts only the order row for the amount, confirms against Toss
 * with it, and grants on a `DONE` (or already-`WAITING`-promoted) state. Expected failures come
 * back as typed results; Toss network/transport failure throws from the client boundary only for
 * `network` (retryable), while rejections are results the route maps to safe codes.
 */
export function createConfirmPayment(deps: ConfirmDependencies) {
  return async function confirmPayment({
    userId,
    orderId,
    paymentKey,
  }: {
    userId: string;
    orderId: string;
    paymentKey: string;
  }): Promise<ConfirmOutcome> {
    const order = await deps.findOrderByOrderId(orderId);
    if (!order) {
      return { ok: false, code: 'order_not_found' };
    }
    if (order.userId !== userId) {
      return { ok: false, code: 'order_not_owned' };
    }
    if (isSubscriptionOrderId(orderId)) {
      /* A billing-key charge is settled by the subscription runner; a payment confirm (client or
         webhook DONE recovery) racing it could otherwise mark the pending order failed. */
      return { ok: false, code: 'payment_not_confirmable' };
    }
    if (order.status === 'credited') {
      return { ok: true, status: 'already_credited' };
    }
    if (order.status !== 'pending' && order.status !== 'confirmed') {
      return { ok: false, code: 'payment_not_confirmable' };
    }

    const confirmed = await deps.toss.confirmPayment({
      paymentKey,
      orderId,
      amount: order.amountKrw,
    });

    if (!confirmed.ok) {
      if (confirmed.code === 'network' || confirmed.code === 'unavailable') {
        /* Transport failure: the payment may or may not be confirmed upstream. Do NOT mark the
           order failed — a retry (client or webhook) resolves it. */
        throw new TossUnavailableError();
      }
      if (isTerminalRejection(confirmed.code)) {
        await deps.markFailed(orderId, `toss_${confirmed.code}`);
      }
      return { ok: false, code: 'payment_rejected', tossCode: confirmed.code };
    }

    if (confirmed.status !== 'DONE') {
      /* Toss answered but the payment is not in a capturable state (e.g. still WAITING after a
         double confirm race resolved as REJECTED_* downstream). Surface the state, change nothing. */
      return { ok: false, code: 'payment_not_confirmable', tossStatus: confirmed.status };
    }

    const confirmedOrder = await deps.markConfirmed(orderId, confirmed.paymentKey);
    if (!confirmedOrder) {
      return { ok: false, code: 'order_not_found' };
    }

    const grant = await deps.grantCredits({ order: confirmedOrder });
    if (!grant.ok) {
      /* The row refused the transition after markConfirmed reported confirmed: a concurrent
         confirm already owns the grant, or the row moved under us. Re-read decides. */
      const fresh = await deps.findOrderByOrderId(orderId);
      if (fresh?.status === 'credited') {
        return { ok: true, status: 'already_credited' };
      }
      return { ok: false, code: 'payment_not_confirmable' };
    }
    if ('alreadyCredited' in grant && grant.alreadyCredited) {
      return { ok: true, status: 'already_credited' };
    }
    return { ok: true, status: 'credited' };
  };
}

/** Thrown when Toss could not be reached; the route maps it to a retryable 502-style code
 *  without exposing transport details. */
export class TossUnavailableError extends Error {
  readonly code = 'toss_unavailable';
  constructor() {
    super('Payment provider unavailable');
  }
}

export type WebhookTransition =
  | { action: 'confirm_and_grant'; orderId: string; paymentKey: string }
  | { action: 'recover_credits'; orderId: string }
  | { action: 'ignore'; reason: 'duplicate' | 'irrelevant' };

const CANCEL_EVENTS = new Set(['CANCELED_PAYMENT', 'PARTIAL_CANCELED']);

/**
 * Decides what a signature-verified webhook event means for an order, given whether this
 * delivery is the first to see its `eventId`. Only cancellation moves money on this path —
 * the confirm API response remains the sole grant trigger; a fresh success event for an order
 * that never got confirmed (client died mid-redirect) is routed through the same confirm+grant
 * machinery after a provider re-query, which the caller performs with `getPayment`.
 */
export function planWebhookTransition(args: {
  eventType: string;
  status: string;
  orderId?: string;
  paymentKey?: string;
  orderStatus: OrderView['status'] | null;
  duplicate: boolean;
}): WebhookTransition {
  if (args.duplicate) {
    return { action: 'ignore', reason: 'duplicate' };
  }
  if (!args.orderId) {
    return { action: 'ignore', reason: 'irrelevant' };
  }
  if (CANCEL_EVENTS.has(args.eventType) || args.status === 'CANCELED') {
    return { action: 'recover_credits', orderId: args.orderId };
  }
  if (args.status === 'DONE' && args.orderStatus !== 'credited' && args.paymentKey) {
    return {
      action: 'confirm_and_grant',
      orderId: args.orderId,
      paymentKey: args.paymentKey,
    };
  }
  return { action: 'ignore', reason: 'irrelevant' };
}
