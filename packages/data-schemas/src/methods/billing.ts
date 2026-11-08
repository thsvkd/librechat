import type { FilterQuery } from 'mongoose';
import type {
  IBillingOrder,
  BillingOrderRecord,
  IBillingSubscription,
  BillingOrderCreateData,
  BillingSubscriptionPatch,
  BillingSubscriptionFence,
  BillingSubscriptionRecord,
} from '~/types';
import { createIndexesWithRetry } from '~/utils/retry';

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: number }).code === 11000
  );
}

/** Plain, storage-neutral view of an order row; `null` ids normalize to null. */
function toRecord(doc: IBillingOrder | null): BillingOrderRecord | null {
  if (!doc) {
    return null;
  }
  const lean = doc.toObject ? (doc.toObject() as unknown as Record<string, unknown>) : doc;
  return {
    ...(lean as unknown as BillingOrderRecord),
    _id: doc._id?.toString() as BillingOrderRecord['_id'],
    userId: doc.userId?.toString() as unknown as BillingOrderRecord['userId'],
    creditedTxId: doc.creditedTxId?.toString() as unknown as BillingOrderRecord['creditedTxId'],
    recoveredTxId: doc.recoveredTxId?.toString() as unknown as BillingOrderRecord['recoveredTxId'],
  };
}

/** Plain view of a subscription row; `billingKey` survives only when the query selected it. */
function toSubscriptionRecord(
  doc: Partial<IBillingSubscription> | null,
): BillingSubscriptionRecord | null {
  if (!doc) {
    return null;
  }
  return {
    _id: String(doc._id),
    userId: String(doc.userId),
    customerKey: doc.customerKey as string,
    planId: doc.planId as string,
    status: doc.status as BillingSubscriptionRecord['status'],
    ...(doc.billingKey != null ? { billingKey: doc.billingKey } : {}),
    periodStart: doc.periodStart ?? null,
    periodEnd: doc.periodEnd as Date,
    nextChargeAt: doc.nextChargeAt ?? null,
    failCount: doc.failCount ?? 0,
    graceUntil: doc.graceUntil ?? null,
    ...(doc.authKeyHashes != null ? { authKeyHashes: doc.authKeyHashes } : {}),
  };
}

/** Consumed authKey fingerprints kept per account; the cap keeps the row bounded. */
const AUTH_KEY_HISTORY = 10;

const leaseFree = (now: Date) => ({ $or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }] });

export interface BillingMethods {
  /** Inserts a `pending` order. Returns null when the orderId already exists (client retry). */
  createBillingOrder: (data: BillingOrderCreateData) => Promise<BillingOrderRecord | null>;
  findBillingOrderByOrderId: (orderId: string) => Promise<BillingOrderRecord | null>;
  findBillingOrdersByUser: (userId: string) => Promise<BillingOrderRecord[]>;
  /**
   * One user's top-up orders still waiting on their grant (`pending`, or `confirmed` without a
   * credit), created at or after `since`, newest first, at most `limit`. The reconcile pass reads
   * these to settle a payment whose browser never came back to confirm it.
   */
  findUnsettledTopupOrders: (
    userId: string,
    since: Date,
    limit: number,
  ) => Promise<BillingOrderRecord[]>;
  /** Records the Toss payment key and moves `pending → confirmed`. Only a pending order confirms. */
  markBillingOrderConfirmed: (
    orderId: string,
    paymentKey: string,
  ) => Promise<BillingOrderRecord | null>;
  /**
   * The exactly-once grant fence: atomically claims `confirmed → credited` by setting
   * `creditedTxId` only while it is still null. Resolves true for the single winning caller;
   * every other concurrent or repeated call resolves false. `creditedTxId` is a generated id used
   * purely as the fence token — the ledger row itself gets its own document id.
   */
  markBillingOrderCredited: (orderId: string, creditedTxId: string) => Promise<boolean>;
  /**
   * Undoes a grant fence whose balance write failed: `credited → confirmed` and clears
   * `creditedTxId`, only while the row still carries this caller's token, so it can never undo a
   * grant another caller completed. True when it reverted the row.
   */
  releaseBillingOrderCredit: (orderId: string, creditedTxId: string) => Promise<boolean>;
  markBillingOrderFailed: (orderId: string, failureCode: string) => Promise<boolean>;
  /** Applies a webhook lifecycle state; refuses to move a `credited` order backwards. */
  setBillingOrderLifecycle: (
    orderId: string,
    status: 'failed' | 'canceled',
    eventType: string,
  ) => Promise<boolean>;
  /**
   * Accumulates the KRW a cancel covered, capped at the order price, and moves a credited row to
   * `canceled` only once the whole amount is covered. Partial cancels keep the row `credited`:
   * it still carries value that was paid for. Returns the fresh row (or null when unknown).
   */
  addBillingOrderCanceledAmount: (
    orderId: string,
    amount: number,
  ) => Promise<BillingOrderRecord | null>;
  /**
   * The exactly-once recovery fence, mirroring `markBillingOrderCredited`: atomically claims
   * `recoveredTxId` only while it is still null, on a row that was actually credited. True for
   * the single winning caller; repeated or concurrent cancels see false and skip the clawback.
   * "Credited" means `creditedTxId` is set, so a row a full cancel already moved to `canceled`
   * still recovers.
   */
  claimBillingOrderRecovery: (orderId: string, recoveredTxId: string) => Promise<boolean>;
  /** Claims a webhook eventId; false when the event was already seen (duplicate delivery). */
  claimBillingEvent: (event: {
    orderId: string;
    paymentKey?: string;
    eventId?: string;
    eventType: string;
    raw?: Record<string, unknown>;
  }) => Promise<boolean>;
  /** Order ids only, for the erasure cascade that deletes events by their orders. */
  findBillingOrdersForErasure: (filter: { userId: unknown }) => Promise<Array<{ orderId: string }>>;
  deleteBillingOrders: (filter: FilterQuery<IBillingOrder>) => Promise<{ deletedCount: number }>;
  deleteBillingEventsByOrderIds: (orderIds: string[]) => Promise<{ deletedCount: number }>;
  deleteBillingSubscriptionForUser: (filter: {
    userId: unknown;
  }) => Promise<{ deletedCount: number }>;
  /** Releases a claimed eventId after processing failed, so the next redelivery retries. */
  deleteBillingEventByEventId: (eventId: string) => Promise<{ deletedCount: number }>;
  /** The user's subscription without its billing key, or null when they never subscribed. */
  findBillingSubscriptionByUser: (userId: string) => Promise<BillingSubscriptionRecord | null>;
  /**
   * (Re)starts the user's subscription with a freshly issued billing key, due now and leased to
   * the caller for the first charge. Resolves null when the user already has an `active`
   * subscription, a runner holds its lease, or `authKeyHash` was already consumed, so two
   * subscribe requests (or a replayed success URL) cannot both charge.
   */
  startBillingSubscription: (data: {
    userId: string;
    customerKey: string;
    planId: string;
    billingKey: string;
    authKeyHash: string;
    now: Date;
    leaseUntil: Date;
  }) => Promise<BillingSubscriptionRecord | null>;
  /**
   * The renewal fence: atomically leases one due `active`/`past_due` subscription whose lease is
   * free, so concurrent runners each get a different row (or null). Includes the billing key.
   */
  claimDueBillingSubscription: (
    now: Date,
    leaseUntil: Date,
  ) => Promise<BillingSubscriptionRecord | null>;
  /**
   * Applies the outcome of one charge attempt and releases the lease, only while the row is
   * still on that attempt (`fence`) and not canceled. True when this call applied it.
   */
  settleBillingSubscription: (
    id: string,
    fence: BillingSubscriptionFence,
    patch: BillingSubscriptionPatch,
  ) => Promise<boolean>;
  /**
   * Cancels a live subscription and drops its billing key. Null when there is nothing this call
   * may cancel: no live row, a runner holds its lease (a charge is in flight), or the first
   * charge is still unsettled (Toss may have captured it; the key must stay to settle it).
   */
  cancelBillingSubscription: (
    userId: string,
    now: Date,
  ) => Promise<BillingSubscriptionRecord | null>;
  /**
   * Writes the subscription charge's ledger row under a fixed id, so a replayed grant writes it
   * at most once. Resolves false when the row already exists. `rawAmount` is the credit delta.
   */
  recordSubscriptionLedger: (entry: {
    transactionId: string;
    user: string;
    rawAmount: number;
    orderId: string;
  }) => Promise<boolean>;
}

export function createBillingMethods(mongoose: typeof import('mongoose')): BillingMethods {
  const indexPromises = new Map<string, Promise<unknown>>();
  function ensureIndexes(modelName = 'BillingOrder'): Promise<unknown> {
    let promise = indexPromises.get(modelName);
    if (!promise) {
      promise = createIndexesWithRetry(mongoose.models[modelName]).catch((error: unknown) => {
        indexPromises.delete(modelName);
        throw error;
      });
      indexPromises.set(modelName, promise);
    }
    return promise;
  }

  async function createBillingOrder(
    data: BillingOrderCreateData,
  ): Promise<BillingOrderRecord | null> {
    await ensureIndexes();
    const Order = mongoose.models.BillingOrder;
    try {
      const doc = await Order.create({ ...data, status: 'pending' });
      return toRecord(doc as IBillingOrder);
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        return null;
      }
      throw error;
    }
  }

  async function findBillingOrderByOrderId(orderId: string): Promise<BillingOrderRecord | null> {
    const doc = await mongoose.models.BillingOrder.findOne({ orderId }).lean<IBillingOrder>();
    return toRecord(doc ?? null);
  }

  async function findBillingOrdersByUser(userId: string): Promise<BillingOrderRecord[]> {
    const docs = await mongoose.models.BillingOrder.find({ userId })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean<IBillingOrder[]>();
    return docs.map((doc) => toRecord(doc) as BillingOrderRecord);
  }

  async function findUnsettledTopupOrders(
    userId: string,
    since: Date,
    limit: number,
  ): Promise<BillingOrderRecord[]> {
    const docs = await mongoose.models.BillingOrder.find({
      userId,
      kind: 'topup',
      status: { $in: ['pending', 'confirmed'] },
      createdAt: { $gte: since },
    })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean<IBillingOrder[]>();
    return docs.map((doc) => toRecord(doc) as BillingOrderRecord);
  }

  async function markBillingOrderConfirmed(
    orderId: string,
    paymentKey: string,
  ): Promise<BillingOrderRecord | null> {
    const doc = await mongoose.models.BillingOrder.findOneAndUpdate(
      { orderId, status: 'pending' },
      { $set: { status: 'confirmed', paymentKey } },
      { new: true },
    ).lean<IBillingOrder>();
    if (doc) {
      return toRecord(doc);
    }
    /* Already confirmed/credited: idempotent confirm returns the current row so the caller can
       still proceed to the grant, which is fenced separately. */
    return findBillingOrderByOrderId(orderId);
  }

  async function markBillingOrderCredited(orderId: string, creditedTxId: string): Promise<boolean> {
    /* `orderId` is the merchant id; the wiring passes it through, so fence on it. Mongoose casts
       the string token to the ObjectId column on set. */
    const doc = await mongoose.models.BillingOrder.findOneAndUpdate(
      { orderId, status: 'confirmed', creditedTxId: null },
      { $set: { status: 'credited', creditedTxId } },
      { new: true },
    ).lean<IBillingOrder>();
    return doc != null;
  }

  async function releaseBillingOrderCredit(
    orderId: string,
    creditedTxId: string,
  ): Promise<boolean> {
    const result = await mongoose.models.BillingOrder.updateOne(
      { orderId, status: 'credited', creditedTxId },
      { $set: { status: 'confirmed', creditedTxId: null } },
    );
    return result.modifiedCount > 0;
  }

  async function markBillingOrderFailed(orderId: string, failureCode: string): Promise<boolean> {
    const result = await mongoose.models.BillingOrder.updateOne(
      { orderId, status: 'pending' },
      { $set: { status: 'failed', failureCode } },
    );
    return result.modifiedCount > 0;
  }

  async function setBillingOrderLifecycle(
    orderId: string,
    status: 'failed' | 'canceled',
    eventType: string,
  ): Promise<boolean> {
    /* A credited order keeps its status: money is already spent as credits. The lifecycle event
       is still recorded on the row for reconciliation. */
    const result = await mongoose.models.BillingOrder.updateOne(
      { orderId },
      {
        $set: {
          lastEventType: eventType,
          ...(status === 'failed' ? { failureCode: eventType } : {}),
        },
      },
    );
    if (result.modifiedCount === 0 && result.matchedCount === 0) {
      return false;
    }
    await mongoose.models.BillingOrder.updateOne(
      { orderId, status: { $in: ['pending', 'confirmed'] } },
      { $set: { status } },
    );
    return true;
  }

  async function addBillingOrderCanceledAmount(
    orderId: string,
    amount: number,
  ): Promise<BillingOrderRecord | null> {
    const Order = mongoose.models.BillingOrder as import('mongoose').Model<IBillingOrder>;
    const row = await Order.findOne({ orderId }).lean<IBillingOrder>();
    if (!row) {
      return null;
    }
    const canceled = Math.min(row.amountKrw, (row.canceledAmountKrw ?? 0) + Math.max(0, amount));
    /* A credited order flips to `canceled` only when the cancel covers the full price; a partial
       cancel leaves it credited because the user still holds value they paid for. */
    const fullyCanceled = canceled >= row.amountKrw;
    const doc = await Order.findOneAndUpdate(
      { orderId },
      {
        $set: {
          canceledAmountKrw: canceled,
          ...(fullyCanceled ? { status: 'canceled' as const } : {}),
        },
      },
      { new: true, setDefaultsOnInsert: true },
    ).lean<IBillingOrder>();
    return toRecord(doc ?? null);
  }

  async function claimBillingOrderRecovery(
    orderId: string,
    recoveredTxId: string,
  ): Promise<boolean> {
    /* The fence token arrives as a 24-hex string id; the column is an ObjectId, so cast it here
       rather than widening the storage type. "Was credited" is `creditedTxId` being set, not the
       status: the refund flow records the cancel first, which moves a fully canceled row from
       `credited` to `canceled` before this claim runs. */
    const doc = await mongoose.models.BillingOrder.findOneAndUpdate(
      { orderId, creditedTxId: { $ne: null }, recoveredTxId: null },
      { $set: { recoveredTxId: new mongoose.Types.ObjectId(recoveredTxId) } },
      { new: true },
    ).lean<IBillingOrder>();
    return doc != null;
  }

  async function claimBillingEvent(event: {
    orderId: string;
    paymentKey?: string;
    eventId?: string;
    eventType: string;
    raw?: Record<string, unknown>;
  }): Promise<boolean> {
    try {
      await mongoose.models.BillingEvent.create({ ...event, processed: true });
      return true;
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        return false;
      }
      throw error;
    }
  }

  async function findBillingOrdersForErasure(filter: {
    userId: unknown;
  }): Promise<Array<{ orderId: string }>> {
    const docs = await mongoose.models.BillingOrder.find(filter)
      .select({ orderId: 1 })
      .lean<Array<{ orderId: string }>>();
    return docs;
  }

  async function deleteBillingOrders(
    filter: FilterQuery<IBillingOrder>,
  ): Promise<{ deletedCount: number }> {
    const result = await mongoose.models.BillingOrder.deleteMany(filter);
    return { deletedCount: result.deletedCount ?? 0 };
  }

  async function deleteBillingEventsByOrderIds(
    orderIds: string[],
  ): Promise<{ deletedCount: number }> {
    if (orderIds.length === 0) {
      return { deletedCount: 0 };
    }
    const result = await mongoose.models.BillingEvent.deleteMany({ orderId: { $in: orderIds } });
    return { deletedCount: result.deletedCount ?? 0 };
  }

  async function deleteBillingSubscriptionForUser(filter: {
    userId: unknown;
  }): Promise<{ deletedCount: number }> {
    const result = await mongoose.models.BillingSubscription.deleteMany(filter);
    return { deletedCount: result.deletedCount ?? 0 };
  }

  async function deleteBillingEventByEventId(eventId: string): Promise<{ deletedCount: number }> {
    const result = await mongoose.models.BillingEvent.deleteMany({ eventId });
    return { deletedCount: result.deletedCount ?? 0 };
  }

  async function findBillingSubscriptionByUser(
    userId: string,
  ): Promise<BillingSubscriptionRecord | null> {
    const doc = await mongoose.models.BillingSubscription.findOne({
      userId,
    }).lean<IBillingSubscription>();
    return toSubscriptionRecord(doc ?? null);
  }

  async function startBillingSubscription(data: {
    userId: string;
    customerKey: string;
    planId: string;
    billingKey: string;
    authKeyHash: string;
    now: Date;
    leaseUntil: Date;
  }): Promise<BillingSubscriptionRecord | null> {
    /* The unique userId index turns "an active or leased row exists" into a duplicate-key upsert,
       which is the refusal: the filter only matches a row this call may take over. */
    await ensureIndexes('BillingSubscription');
    try {
      const doc = await mongoose.models.BillingSubscription.findOneAndUpdate(
        /* `authKeyHashes: $ne` makes a replayed authKey a non-match, so it lands on the same
           duplicate-key refusal, atomically with the write. */
        {
          userId: data.userId,
          status: { $ne: 'active' },
          authKeyHashes: { $ne: data.authKeyHash },
          ...leaseFree(data.now),
        },
        {
          $set: {
            customerKey: data.customerKey,
            planId: data.planId,
            billingKey: data.billingKey,
            status: 'active',
            periodStart: null,
            periodEnd: data.now,
            nextChargeAt: data.now,
            failCount: 0,
            graceUntil: null,
            leaseUntil: data.leaseUntil,
          },
          $push: { authKeyHashes: { $each: [data.authKeyHash], $slice: -AUTH_KEY_HISTORY } },
        },
        { upsert: true, new: true },
      )
        .select('+billingKey')
        .lean<IBillingSubscription>();
      return toSubscriptionRecord(doc ?? null);
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        return null;
      }
      throw error;
    }
  }

  async function claimDueBillingSubscription(
    now: Date,
    leaseUntil: Date,
  ): Promise<BillingSubscriptionRecord | null> {
    const doc = await mongoose.models.BillingSubscription.findOneAndUpdate(
      {
        status: { $in: ['active', 'past_due'] },
        nextChargeAt: { $lte: now },
        billingKey: { $type: 'string' },
        ...leaseFree(now),
      },
      { $set: { leaseUntil } },
      { new: true, sort: { nextChargeAt: 1 } },
    )
      .select('+billingKey')
      .lean<IBillingSubscription>();
    return toSubscriptionRecord(doc ?? null);
  }

  async function settleBillingSubscription(
    id: string,
    fence: BillingSubscriptionFence,
    patch: BillingSubscriptionPatch,
  ): Promise<boolean> {
    const { clearBillingKey, ...set } = patch;
    const result = await mongoose.models.BillingSubscription.updateOne(
      {
        _id: id,
        periodEnd: fence.periodEnd,
        failCount: fence.failCount,
        status: { $ne: 'canceled' },
      },
      {
        $set: { ...set, leaseUntil: null },
        ...(clearBillingKey ? { $unset: { billingKey: 1 } } : {}),
      },
    );
    return result.modifiedCount > 0;
  }

  async function cancelBillingSubscription(
    userId: string,
    now: Date,
  ): Promise<BillingSubscriptionRecord | null> {
    /* A leased row is mid-charge; canceling under it would let the charge land on a canceled
       subscription and let a re-subscribe run beside it, so the caller is told to retry. */
    const doc = await mongoose.models.BillingSubscription.findOneAndUpdate(
      { userId, status: { $ne: 'canceled' }, periodStart: { $ne: null }, ...leaseFree(now) },
      { $set: { status: 'canceled' }, $unset: { billingKey: 1 } },
      { new: true },
    ).lean<IBillingSubscription>();
    return toSubscriptionRecord(doc ?? null);
  }

  async function recordSubscriptionLedger(entry: {
    transactionId: string;
    user: string;
    rawAmount: number;
    orderId: string;
  }): Promise<boolean> {
    /* A credits row is a plain credit delta: rate 1, tokenValue = rawAmount (as settleAutoRefill
       records it). The fixed _id is the replay guard. */
    try {
      await mongoose.models.Transaction.create({
        _id: entry.transactionId,
        user: entry.user,
        tokenType: 'credits',
        context: 'subscriptionCharge',
        rawAmount: entry.rawAmount,
        rate: 1,
        tokenValue: entry.rawAmount,
        messageId: entry.orderId,
      });
      return true;
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        return false;
      }
      throw error;
    }
  }

  return {
    recordSubscriptionLedger,
    findBillingSubscriptionByUser,
    startBillingSubscription,
    claimDueBillingSubscription,
    settleBillingSubscription,
    cancelBillingSubscription,
    createBillingOrder,
    findBillingOrderByOrderId,
    findBillingOrdersByUser,
    findUnsettledTopupOrders,
    markBillingOrderConfirmed,
    markBillingOrderCredited,
    releaseBillingOrderCredit,
    markBillingOrderFailed,
    setBillingOrderLifecycle,
    addBillingOrderCanceledAmount,
    claimBillingOrderRecovery,
    claimBillingEvent,
    findBillingOrdersForErasure,
    deleteBillingOrders,
    deleteBillingEventsByOrderIds,
    deleteBillingSubscriptionForUser,
    deleteBillingEventByEventId,
  };
}
