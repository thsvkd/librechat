import { Schema } from 'mongoose';
import type { IBillingEvent, IBillingOrder, IBillingSubscription } from '~/types';
import {
  BILLING_EVENT_STATUSES,
  BILLING_ORDER_KINDS,
  BILLING_ORDER_STATUSES,
  BILLING_SUB_STATUSES,
} from '~/types';

/**
 * Payment orders. `orderId` is the merchant order id sent to Toss and is the natural key the
 * confirm endpoint and webhooks are matched on; `_id` stays a generated ObjectId so tenant
 * scoping and the erasure pipeline treat it like every other record.
 */
const billingOrderSchema: Schema<IBillingOrder> = new Schema<IBillingOrder>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    orderId: {
      type: String,
      required: true,
      unique: true,
    },
    kind: {
      type: String,
      enum: [...BILLING_ORDER_KINDS],
      required: true,
    },
    planId: {
      type: String,
    },
    /** The price the order was created at; confirm compares this to the Toss amount. */
    amountKrw: {
      type: Number,
      required: true,
      min: 0,
    },
    credits: {
      type: Number,
      required: true,
      min: 0,
    },
    status: {
      type: String,
      enum: [...BILLING_ORDER_STATUSES],
      default: 'pending',
      index: true,
    },
    /** Toss payment key, set when the payment is confirmed. */
    paymentKey: {
      type: String,
      index: true,
    },
    /** The ledger transaction that carries the granted credits; doubles as the grant fence. */
    creditedTxId: {
      type: Schema.Types.ObjectId,
      default: null,
    },
    failureCode: {
      type: String,
    },
    /** Last payment lifecycle state reported by Toss webhooks, for reconciliation. */
    lastEventType: {
      type: String,
    },
    /** Running total of KRW canceled against this payment (see the type doc). */
    canceledAmountKrw: {
      type: Number,
      default: 0,
      min: 0,
    },
    /** The ledger transaction that carries the credit recovery; doubles as the recover fence. */
    recoveredTxId: {
      type: Schema.Types.ObjectId,
      default: null,
    },
    tenantId: {
      type: String,
      index: true,
    },
  },
  { timestamps: true },
);

billingOrderSchema.index({ userId: 1, createdAt: -1 });
/** At most one ledger transaction per order even if two grant paths race. */
billingOrderSchema.index(
  { creditedTxId: 1 },
  { unique: true, partialFilterExpression: { creditedTxId: { $type: 'objectId' } } },
);
/** At most one recovery transaction per order even if two cancel paths race. */
billingOrderSchema.index(
  { recoveredTxId: 1 },
  { unique: true, partialFilterExpression: { recoveredTxId: { $type: 'objectId' } } },
);

/**
 * Raw webhook lifecycle events keyed by Toss's `eventId`, which is unique per event and repeated
 * on retries. The unique index is the dedupe: processing claims an eventId with an insert.
 */
const billingEventSchema: Schema<IBillingEvent> = new Schema<IBillingEvent>(
  {
    orderId: {
      type: String,
      required: true,
      index: true,
    },
    paymentKey: {
      type: String,
      index: true,
    },
    eventId: {
      type: String,
      unique: true,
      sparse: true,
    },
    eventType: {
      type: String,
      required: true,
    },
    status: {
      type: String,
      enum: [...BILLING_EVENT_STATUSES],
      default: 'succeeded',
    },
    /** Whether this delivery claimed (first saw) the eventId. */
    processed: {
      type: Boolean,
      default: true,
    },
    raw: { type: Schema.Types.Mixed },
    tenantId: {
      type: String,
      index: true,
    },
  },
  { timestamps: true },
);

/**
 * One card kept on file for a user, plus the subscription state it renews. `customerKey` is our
 * stable per-user identifier sent to Toss; the billing key is opaque, usable only with the
 * server-side secret key, and excluded from every read that does not ask for it.
 */
const billingSubscriptionSchema: Schema<IBillingSubscription> = new Schema<IBillingSubscription>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      unique: true,
    },
    customerKey: {
      type: String,
      required: true,
      unique: true,
    },
    planId: {
      type: String,
      required: true,
    },
    status: {
      type: String,
      enum: [...BILLING_SUB_STATUSES],
      default: 'active',
    },
    billingKey: {
      type: String,
      maxlength: 200,
      select: false,
    },
    periodStart: {
      type: Date,
      default: null,
    },
    periodEnd: {
      type: Date,
      required: true,
    },
    /** Null parks the row: the runner never claims it (an unresolved first charge). */
    nextChargeAt: {
      type: Date,
      default: null,
    },
    failCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    graceUntil: {
      type: Date,
      default: null,
    },
    leaseUntil: {
      type: Date,
      default: null,
    },
    authKeyHashes: {
      type: [String],
    },
    tenantId: {
      type: String,
      index: true,
    },
  },
  { timestamps: true },
);

/** The renewal runner's scan: due, chargeable subscriptions. */
billingSubscriptionSchema.index({ status: 1, nextChargeAt: 1 });

export { billingOrderSchema, billingEventSchema, billingSubscriptionSchema };
