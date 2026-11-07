import type { FilterQuery } from 'mongoose';
import type { BillingOrderCreateData, BillingOrderRecord, IBillingOrder } from '~/types';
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

export interface BillingMethods {
  /** Inserts a `pending` order. Returns null when the orderId already exists (client retry). */
  createBillingOrder: (data: BillingOrderCreateData) => Promise<BillingOrderRecord | null>;
  findBillingOrderByOrderId: (orderId: string) => Promise<BillingOrderRecord | null>;
  findBillingOrdersByUser: (userId: string) => Promise<BillingOrderRecord[]>;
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
}

export function createBillingMethods(mongoose: typeof import('mongoose')): BillingMethods {
  let indexPromise: Promise<unknown> | null = null;
  function ensureIndexes(): Promise<unknown> {
    if (!indexPromise) {
      indexPromise = createIndexesWithRetry(mongoose.models.BillingOrder).catch(
        (error: unknown) => {
          indexPromise = null;
          throw error;
        },
      );
    }
    return indexPromise;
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
    /* The fence token arrives as a string id (a UUID from the refund flow); the column is an
       ObjectId, so cast it here rather than widening the storage type. */
    const doc = await mongoose.models.BillingOrder.findOneAndUpdate(
      { orderId, status: 'credited', recoveredTxId: null },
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

  return {
    createBillingOrder,
    findBillingOrderByOrderId,
    findBillingOrdersByUser,
    markBillingOrderConfirmed,
    markBillingOrderCredited,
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
