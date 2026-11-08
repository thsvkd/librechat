import { Types } from 'mongoose';
import type { TossClient } from './toss';

/** The credited-order view the refund flow needs; mirrors data-schemas' BillingOrderRecord
 *  narrowed to what this module reads, so no Mongoose type crosses the boundary. */
export interface RefundableOrder {
  _id: string;
  orderId: string;
  userId: string;
  credits: number;
  amountKrw: number;
  status: 'pending' | 'confirmed' | 'credited' | 'failed' | 'canceled';
  paymentKey?: string | null;
  /** KRW already canceled against this payment, tracked on the order row. */
  canceledAmountKrw?: number;
}

export type RefundOutcome =
  /** Nothing was captured (or nothing remained to recover): no clawback, cancel acknowledged. */
  | { ok: true; status: 'no_credits_to_recover' }
  /** This call won the recovery fence and removed `recovered` credits from the balance. */
  | { ok: true; status: 'recovered'; recovered: number }
  /** An earlier cancel already ran the recovery for this order; replay-safe success. */
  | { ok: true; status: 'already_recovered' }
  | { ok: false; code: 'order_not_found' }
  /** Toss refused the cancel for a reason the operator must see (insufficient balance, window). */
  | { ok: false; code: 'cancel_rejected'; tossStatus?: number }
  /** Toss could not be reached; the caller keeps the order as-is and lets redelivery retry. */
  | { ok: false; code: 'toss_unavailable' };

export interface RefundDependencies {
  toss: Pick<TossClient, 'cancelPayment'>;
  findOrderByOrderId: (orderId: string) => Promise<RefundableOrder | null>;
  /** Accumulates the canceled KRW on the row (capped at price, flips fully-canceled rows). */
  addCanceledAmount: (orderId: string, amount: number) => Promise<RefundableOrder | null>;
  /** Atomic `recoveredTxId: null → id` claim on a credited row; true for the single winner.
   *  The token must be a 24-hex ObjectId string: it doubles as the ledger transaction's `_id`. */
  claimRecovery: (orderId: string, recoveredTxId: string) => Promise<boolean>;
  /** Removes credits; the data-schemas implementation floors the balance at 0. */
  updateBalance: (args: { user: string; incrementValue: number }) => Promise<unknown>;
  /** The clawback ledger row for audit, keyed by `orderId`. The balance move is this module's own
   *  step, so the implementation must not let createTransaction double-apply it. */
  recordRefundAudit: (args: { user: string; credits: number; orderId: string }) => Promise<void>;
}

/** Unused portion of the grant: credits proportional to the KRW newly canceled this call, after
 *  everything a previous cancel already covered. Integer floor keeps the clawback conservative —
 *  rounding down recovers slightly less than owed, never more. */
export function unusedCreditsForCancel(order: RefundableOrder, cancelAmountKrw: number): number {
  if (order.credits <= 0 || order.amountKrw <= 0) {
    return 0;
  }
  const alreadyCovered = Math.min(order.amountKrw, order.canceledAmountKrw ?? 0);
  const newlyCovered = Math.min(order.amountKrw, alreadyCovered + Math.max(0, cancelAmountKrw));
  const share = (newlyCovered - alreadyCovered) / order.amountKrw;
  return Math.floor(order.credits * share);
}

/**
 * Cancels a payment at Toss and claws back the unused credits (design §4.2: recover only the
 * unused portion, floor at zero — the floor lives in `updateBalance`). The recovery runs through
 * its own exactly-once fence (`recoveredTxId`), separate from the grant fence, so a cancel racing
 * a confirm or repeating across webhook redeliveries moves the balance at most once per covered
 * KRW. Toss transport failure never mutates anything: the event claim is released upstream and
 * the redelivery retries.
 */
export function createRefundCredits(deps: RefundDependencies) {
  return async function refundCredits({
    orderId,
    cancelAmountKrw,
    cancelReason,
  }: {
    orderId: string;
    /** Omit for a full cancel of what Toss still holds. */
    cancelAmountKrw?: number;
    /** Safe, stable reason code (Toss requires one; never free text). */
    cancelReason: string;
  }): Promise<RefundOutcome> {
    const order = await deps.findOrderByOrderId(orderId);
    if (!order) {
      return { ok: false, code: 'order_not_found' };
    }

    const amount = cancelAmountKrw ?? order.amountKrw;
    if (!order.paymentKey || amount <= 0) {
      /* Nothing captured under this order (pending/failed) or a zero-amount request: there is
         no money at Toss to cancel and no credits to recover. */
      return { ok: true, status: 'no_credits_to_recover' };
    }

    const canceled = await deps.toss.cancelPayment({
      paymentKey: order.paymentKey,
      cancelReason,
      ...(cancelAmountKrw != null ? { cancelAmount: cancelAmountKrw } : {}),
    });
    if (!canceled.ok) {
      if (canceled.code === 'network' || canceled.code === 'unavailable') {
        return { ok: false, code: 'toss_unavailable' };
      }
      /* `already processed` style rejects (REJECT_* / 4xx) come back as `rejected`; the caller
         logs the status. Do not mutate the order on a refusal we did not understand. */
      return { ok: false, code: 'cancel_rejected', tossStatus: canceled.status };
    }

    const fresh = await deps.addCanceledAmount(orderId, canceled.canceledAmount);
    if (!fresh) {
      return { ok: false, code: 'order_not_found' };
    }

    /* The cancel happened before the grant ever ran (client died mid-redirect, then canceled):
       no credits were issued, so there is nothing to claw back. */
    if (order.status !== 'credited') {
      return { ok: true, status: 'no_credits_to_recover' };
    }

    const recover = unusedCreditsForCancel(
      { ...order, canceledAmountKrw: (fresh.canceledAmountKrw ?? 0) - canceled.canceledAmount },
      canceled.canceledAmount,
    );
    if (recover <= 0) {
      return { ok: true, status: 'no_credits_to_recover' };
    }

    /* One recovery transaction per order (design F: partial clawback floors at zero, so a second
       partial cancel has nothing further to take once the balance is empty). The fence makes the
       first one unique; a replay sees `already_recovered`. */
    const recoveredTxId = new Types.ObjectId().toString();
    const won = await deps.claimRecovery(orderId, recoveredTxId);
    if (!won) {
      return { ok: true, status: 'already_recovered' };
    }

    await deps.updateBalance({ user: order.userId, incrementValue: -recover });
    await deps.recordRefundAudit({ user: order.userId, credits: recover, orderId: order.orderId });

    return { ok: true, status: 'recovered', recovered: recover };
  };
}
