import { logger } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { ConfirmDependencies, OrderView } from './confirm';
import type { TossClient, TossOrderLookupResult } from './toss';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createConfirmPayment } from './confirm';

/** Orders one reconcile call may look up at Toss, one at a time; bounds a request's provider
 *  calls while leaving room for abandoned orders that would otherwise hide an older paid one. */
const RECONCILE_LIMIT = 20;

/** Toss expires an unconfirmed payment after about ten minutes, so an order it still does not
 *  know after this long never opened a payment and can be failed. */
const ABANDONED_AFTER_MS = 15 * 60_000;

/** Toss states in which the payment can never be captured: the order fails, nothing is credited. */
const DEAD_STATES = new Set(['EXPIRED', 'ABORTED', 'CANCELED']);

export type ReconcileSummary = { checked: number; credited: number };

export type ReconcileOrder = OrderView & { createdAt: Date };

type LivePayment = Extract<TossOrderLookupResult, { ok: true }>;

export interface ReconcileDependencies extends ConfirmDependencies {
  toss: Pick<TossClient, 'confirmPayment' | 'getPaymentByOrderId'>;
  /** The user's own `pending`/`confirmed` top-ups created at or after `since`, newest first. */
  findUnsettledTopupOrders: (
    userId: string,
    since: Date,
    limit: number,
  ) => Promise<ReconcileOrder[]>;
  now?: () => Date;
}

/** The lookback window from `billing.reconcileWindowMinutes`; 60 minutes when unset. */
export function getReconcileWindowMs(appConfig?: Pick<AppConfig, 'billing'>): number {
  return (appConfig?.billing?.reconcileWindowMinutes ?? 60) * 60_000;
}

/**
 * Pull-based recovery for a top-up whose browser never returned to `/billing/success` and so
 * never called confirm. Asks Toss about each of the user's recent unsettled orders:
 * - `IN_PROGRESS`: confirms through the existing confirm pipeline (order-row amount);
 * - `DONE` (our confirm landed but its answer or the grant was lost): no second confirm, which
 *   Toss could refuse; when Toss's amount matches the order, records the confirm and grants;
 * - a dead state, or unknown to Toss well past its expiry: fails the order;
 * - anything uncertain: leaves the order for the next pass.
 * The exactly-once grant fence decides who credits, so concurrent or repeated calls credit an
 * order at most once. One order's failure never stops the others.
 */
export function createReconcilePendingOrders(deps: ReconcileDependencies) {
  const clock = deps.now ?? (() => new Date());
  /* Never fails an order on a refusal: the lookup just showed the payment alive, so a refusal is
     re-checked against Toss instead of trusted. */
  const confirmPayment = createConfirmPayment({ ...deps, markFailed: async () => undefined });

  async function failIfDead(orderId: string, status: string): Promise<boolean> {
    if (!DEAD_STATES.has(status)) {
      return false;
    }
    await deps.markFailed(orderId, `toss_${status.toLowerCase()}`);
    return true;
  }

  async function settleDone(order: ReconcileOrder, payment: LivePayment): Promise<boolean> {
    if (payment.totalAmount !== order.amountKrw) {
      logger.warn(`[billing] Reconcile left order ${order.orderId}: Toss amount differs`);
      return false;
    }
    const confirmed = await deps.markConfirmed(order.orderId, payment.paymentKey);
    if (confirmed?.status !== 'confirmed') {
      return false;
    }
    const grant = await deps.grantCredits({ order: confirmed });
    return grant.ok && 'credited' in grant;
  }

  async function settleInProgress(
    userId: string,
    order: ReconcileOrder,
    payment: LivePayment,
  ): Promise<boolean> {
    const outcome = await confirmPayment({
      userId,
      orderId: order.orderId,
      paymentKey: payment.paymentKey,
    });
    if (outcome.ok) {
      return outcome.status === 'credited';
    }
    if (outcome.code === 'payment_rejected') {
      const again = await deps.toss.getPaymentByOrderId(order.orderId);
      if (again.ok) {
        await failIfDead(order.orderId, again.status);
      }
    }
    return false;
  }

  return async function reconcilePendingOrders({
    userId,
    windowMs,
  }: {
    userId: string;
    windowMs: number;
  }): Promise<ReconcileSummary> {
    const now = clock().getTime();
    const orders = await deps.findUnsettledTopupOrders(
      userId,
      new Date(now - windowMs),
      RECONCILE_LIMIT,
    );
    let credited = 0;

    for (const order of orders) {
      try {
        const payment = await deps.toss.getPaymentByOrderId(order.orderId);
        if (!payment.ok) {
          if (payment.code !== 'not_found') {
            logger.warn(`[billing] Reconcile lookup failed for order ${order.orderId}`, {
              code: payment.code,
              status: payment.status,
            });
          } else if (now - new Date(order.createdAt).getTime() >= ABANDONED_AFTER_MS) {
            await deps.markFailed(order.orderId, 'toss_not_found');
          }
          continue;
        }
        if (await failIfDead(order.orderId, payment.status)) {
          continue;
        }
        let settled = false;
        if (payment.status === 'DONE') {
          settled = await settleDone(order, payment);
        } else if (payment.status === 'IN_PROGRESS') {
          settled = await settleInProgress(userId, order, payment);
        }
        if (settled) {
          credited += 1;
        }
      } catch (error) {
        logger.warn(
          `[billing] Reconcile left order ${order.orderId} unsettled`,
          getSafeErrorMetadata(error),
        );
      }
    }

    return { checked: orders.length, credited };
  };
}
