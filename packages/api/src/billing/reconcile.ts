import { logger } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { OrderView, createConfirmPayment } from './confirm';
import type { TossClient } from './toss';
import { getSafeErrorMetadata } from '~/utils/errors';

/** Orders one reconcile call may look up at Toss; bounds the provider calls a request can cause. */
const RECONCILE_LIMIT = 5;

/** Toss states in which the payment can never be captured: the order fails, nothing is credited. */
const DEAD_STATES = new Set(['EXPIRED', 'ABORTED', 'CANCELED']);

export type ReconcileSummary = { checked: number; credited: number };

export interface ReconcileDependencies {
  toss: Pick<TossClient, 'getPaymentByOrderId'>;
  /** The user's own `pending`/`confirmed` top-ups created at or after `since`, newest first. */
  findUnsettledTopupOrders: (userId: string, since: Date, limit: number) => Promise<OrderView[]>;
  /** The existing confirm pipeline; its order-row amount and grant fence do the crediting. */
  confirmPayment: ReturnType<typeof createConfirmPayment>;
  markFailed: (orderId: string, failureCode: string) => Promise<unknown>;
  now?: () => Date;
}

/** The lookback window from `billing.reconcileWindowMinutes`; 60 minutes when unset. */
export function getReconcileWindowMs(appConfig?: Pick<AppConfig, 'billing'>): number {
  return (appConfig?.billing?.reconcileWindowMinutes ?? 60) * 60_000;
}

/**
 * Pull-based recovery for a top-up whose browser never returned to `/billing/success` and so
 * never called confirm. Asks Toss about each of the user's recent unsettled orders and settles it
 * through `confirmPayment`, so the amount comes from the order row and the exactly-once grant
 * fence decides who credits: concurrent or repeated calls credit an order at most once. A dead
 * payment fails the order; an order Toss does not know yet (the user may still be in the payment
 * window) or an uncertain answer leaves it as is for the next pass. One order's failure never
 * stops the others.
 */
export function createReconcilePendingOrders(deps: ReconcileDependencies) {
  const clock = deps.now ?? (() => new Date());

  return async function reconcilePendingOrders({
    userId,
    windowMs,
  }: {
    userId: string;
    windowMs: number;
  }): Promise<ReconcileSummary> {
    const since = new Date(clock().getTime() - windowMs);
    const orders = await deps.findUnsettledTopupOrders(userId, since, RECONCILE_LIMIT);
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
          }
          continue;
        }
        if (DEAD_STATES.has(payment.status)) {
          await deps.markFailed(order.orderId, `toss_${payment.status.toLowerCase()}`);
          continue;
        }
        if (payment.status !== 'IN_PROGRESS' && payment.status !== 'DONE') {
          continue;
        }
        const outcome = await deps.confirmPayment({
          userId,
          orderId: order.orderId,
          paymentKey: payment.paymentKey,
        });
        if (outcome.ok && outcome.status === 'credited') {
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
