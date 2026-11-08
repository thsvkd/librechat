import type { Document, Types } from 'mongoose';

export const BILLING_ORDER_STATUSES = [
  'pending',
  'confirmed',
  'credited',
  'failed',
  'canceled',
] as const;
export type BillingOrderStatus = (typeof BILLING_ORDER_STATUSES)[number];
export const BILLING_ORDER_KINDS = ['subscription', 'topup'] as const;
export type BillingOrderKind = (typeof BILLING_ORDER_KINDS)[number];

/** A payment order in MongoDB; storage-facing. Method contracts return `BillingOrderRecord`. */
export interface IBillingOrder extends Document {
  userId: Types.ObjectId;
  orderId: string;
  kind: BillingOrderKind;
  planId?: string;
  amountKrw: number;
  credits: number;
  status: BillingOrderStatus;
  paymentKey?: string;
  creditedTxId?: Types.ObjectId | null;
  failureCode?: string;
  lastEventType?: string;
  /** Sum of `canceledAmount` across the cancel calls credited against this order, maintained by
   *  `addBillingOrderCanceledAmount`. Drives how many credits a cancel must recover. */
  canceledAmountKrw?: number;
  /** Ledger transaction carrying the last credit recovery; doubles as the recover-once fence. */
  recoveredTxId?: Types.ObjectId | null;
  tenantId?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface IBillingEvent extends Document {
  orderId: string;
  paymentKey?: string;
  eventId?: string;
  eventType: string;
  status: 'succeeded' | 'failed';
  processed: boolean;
  raw?: Record<string, unknown>;
  tenantId?: string;
  createdAt: Date;
  updatedAt: Date;
}

export const BILLING_EVENT_STATUSES = ['succeeded', 'failed'] as const;
export type BillingEventStatus = (typeof BILLING_EVENT_STATUSES)[number];

export const BILLING_SUB_STATUSES = ['active', 'past_due', 'canceled'] as const;
export type BillingSubscriptionStatus = (typeof BILLING_SUB_STATUSES)[number];

export interface IBillingSubscription extends Document {
  userId: Types.ObjectId;
  customerKey: string;
  planId: string;
  status: BillingSubscriptionStatus;
  /** Opaque Toss billing key; `select: false`, read only by the charge paths. */
  billingKey?: string;
  periodStart?: Date | null;
  /** End of the paid period; the next renewal charges for the period starting here. */
  periodEnd: Date;
  /** When the runner should next try to charge (period end, or a retry time after a failure);
   *  null parks the row for an operator. */
  nextChargeAt: Date | null;
  /** Charge failures since the last success; part of the per-attempt order id. */
  failCount: number;
  /** When a `past_due` subscription gets canceled if no charge succeeds before it. */
  graceUntil?: Date | null;
  /** Runner claim: only the holder may charge until it expires. */
  leaseUntil?: Date | null;
  /** SHA-256 of the last Toss `authKey`s this account consumed (capped); refuses a replayed
   *  success URL. The raw key is never stored. */
  authKeyHashes?: string[];
  tenantId?: string;
  createdAt: Date;
  updatedAt: Date;
}

/** A stored subscription as plain data. `billingKey` is present only on the charge-path reads
 *  (`startBillingSubscription`, `claimDueBillingSubscription`). */
export type BillingSubscriptionRecord = {
  _id: string;
  userId: string;
  customerKey: string;
  planId: string;
  status: BillingSubscriptionStatus;
  billingKey?: string;
  periodStart?: Date | null;
  periodEnd: Date;
  nextChargeAt: Date | null;
  failCount: number;
  graceUntil?: Date | null;
  authKeyHashes?: string[];
};

/** Which charge attempt a settle belongs to; a settle that lost the race matches nothing. */
export type BillingSubscriptionFence = { periodEnd: Date; failCount: number };

export type BillingSubscriptionPatch = {
  status?: BillingSubscriptionStatus;
  periodStart?: Date;
  periodEnd?: Date;
  nextChargeAt?: Date | null;
  failCount?: number;
  graceUntil?: Date | null;
  /** Drops the stored billing key (cancellation); nothing can charge the card afterwards. */
  clearBillingKey?: boolean;
};

/** A stored order as plain data with a storage-neutral id (the shape methods return). */
export type BillingOrderRecord = Omit<IBillingOrder, keyof Document> & {
  _id: { toString(): string };
  userId: { toString(): string };
  creditedTxId?: { toString(): string } | null;
  recoveredTxId?: { toString(): string } | null;
};

export type BillingOrderCreateData = {
  userId: Types.ObjectId | string;
  orderId: string;
  kind: BillingOrderKind;
  planId?: string;
  amountKrw: number;
  credits: number;
};
