import crypto from 'crypto';

/** The confirmed-order view `grantCredits` needs; the caller loads it through a data-schemas
 *  method so no Mongoose type crosses this boundary. `orderId` is the merchant order id: the
 *  atomic-transition selector and the id written to the ledger row. */
export interface CreditableOrder {
  orderId: string;
  userId: string;
  credits: number;
  amountKrw: number;
  status: 'pending' | 'confirmed' | 'credited' | 'failed' | 'canceled';
}

export type GrantResult =
  | { ok: true; credited: number; transactionId: string }
  | { ok: true; alreadyCredited: true }
  | { ok: false; code: 'order_not_confirmable' };

export interface GrantCreditsDependencies {
  /** Atomic `confirmed → credited` transition (conditional findOneAndUpdate on
   *  `{ orderId, status: 'confirmed', creditedTxId: null }`, keyed by the merchant order id).
   *  The token must be a 24-hex ObjectId string, the `creditedTxId` column type. Resolves true
   *  when this call won. */
  markCredited: (orderId: string, transactionId: string) => Promise<boolean>;
  /** Undoes this caller's fence (`credited → confirmed`) only while the row still carries
   *  `transactionId`; called when the balance write failed, so a retry can credit. */
  releaseCredit: (orderId: string, transactionId: string) => Promise<unknown>;
  /** The existing optimistic-concurrency balance update from data-schemas. */
  updateBalance: (args: { user: string; incrementValue: number }) => Promise<unknown>;
  /** The ledger row is the audit trail from credits to payment. `rate: 1` pins tokenValue to
   *  the credit amount itself — a payment top-up is not priced by the token tables. */
  recordTransaction: (tx: {
    user: string;
    credits: number;
    orderId: string;
    context: 'paymentTopup';
  }) => Promise<void>;
}

/**
 * Credits a confirmed order exactly once. The atomic transition runs BEFORE the balance write,
 * so a confirm/webhook race leaves exactly one writer; every other caller sees `alreadyCredited`
 * and returns success without touching the balance. A balance failure releases the fence (back to
 * `confirmed`) and propagates, so a later confirm or reconcile credits the order once; silently
 * returning success on a failed credit is what loses or double-spends money.
 */
export function createGrantCredits(deps: GrantCreditsDependencies) {
  return async function grantCredits({ order }: { order: CreditableOrder }): Promise<GrantResult> {
    if (order.status !== 'confirmed') {
      return { ok: false, code: 'order_not_confirmable' };
    }

    const transactionId = crypto.randomBytes(12).toString('hex');
    const won = await deps.markCredited(order.orderId, transactionId);
    if (!won) {
      /** The transition guard already required `status: 'confirmed'`, so the winner credited
       *  the same amount. Success without touching the balance is the replay-safe answer. */
      return { ok: true, alreadyCredited: true };
    }

    try {
      await deps.updateBalance({ user: order.userId, incrementValue: order.credits });
    } catch (error) {
      /* Residual window: a balance write that landed but lost its ack is released too, and the
         retry credits a second time. A failed ledger row below is not released: the balance moved. */
      await deps.releaseCredit(order.orderId, transactionId);
      throw error;
    }
    await deps.recordTransaction({
      user: order.userId,
      credits: order.credits,
      orderId: order.orderId,
      context: 'paymentTopup',
    });

    return { ok: true, credited: order.credits, transactionId };
  };
}
