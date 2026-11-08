const {
  createTossClient,
  createGrantCredits,
  createConfirmPayment,
  createRefundCredits,
  createReconcilePendingOrders,
} = require('@librechat/api');
const db = require('~/models');

/** Wiring-only singleton: the confirm pipeline both `POST /api/billing/confirm` and the webhook
 *  recovery path run through, so exactly-once grant logic exists in one place. All behavior is
 *  in @librechat/api's `createConfirmPayment`; this file only binds it to the app's db methods. */

/** Built lazily: the secret is env-only, so a restart is the reconfiguration path. */
let tossClient = null;
function getTossClient() {
  if (!tossClient) {
    tossClient = createTossClient({ secretKey: process.env.TOSS_SECRET_KEY });
  }
  return tossClient;
}

const grantCredits = createGrantCredits({
  markCredited: (orderId, transactionId) => db.markBillingOrderCredited(orderId, transactionId),
  releaseCredit: (orderId, transactionId) => db.releaseBillingOrderCredit(orderId, transactionId),
  updateBalance: ({ user, incrementValue }) => db.updateBalance({ user, incrementValue }),
  recordTransaction: async ({ user, credits, orderId }) => {
    /* Ledger row only: the balance increment is grantCredits' own step, so `balance` stays
       disabled here (createTransaction would double-add). tokenType 'credits' is priced 1:1. */
    await db.createTransaction({
      user,
      tokenType: 'credits',
      context: 'paymentTopup',
      rawAmount: credits,
      messageId: orderId,
      balance: { enabled: false },
    });
  },
});

/** The recovery half of the money path: cancel at Toss, claw back unused credits behind its own
 *  exactly-once fence. Same ledger discipline as the grant: balance write first, negative credit
 *  row second, never via createTransaction's own balance flag. */
const refundCredits = createRefundCredits({
  toss: { cancelPayment: (args) => getTossClient().cancelPayment(args) },
  findOrderByOrderId: (orderId) => db.findBillingOrderByOrderId(orderId),
  addCanceledAmount: (orderId, amount) => db.addBillingOrderCanceledAmount(orderId, amount),
  claimRecovery: (orderId, recoveredTxId) => db.claimBillingOrderRecovery(orderId, recoveredTxId),
  updateBalance: ({ user, incrementValue }) => db.updateBalance({ user, incrementValue }),
  recordRefundAudit: async ({ user, credits, orderId }) => {
    /* Audit row only: the clawback itself is refundCredits' own updateBalance step, so the
       ledger sign matches the money movement (a negative credit delta) without letting
       createTransaction's balance flag double-apply it. */
    await db.createTransaction({
      user,
      tokenType: 'credits',
      context: 'paymentRefund',
      rawAmount: -credits,
      messageId: orderId,
      balance: { enabled: false },
    });
  },
});

const confirmPayment = createConfirmPayment({
  toss: {
    confirmPayment: (args) => getTossClient().confirmPayment(args),
    getPayment: (paymentKey) => getTossClient().getPayment(paymentKey),
  },
  findOrderByOrderId: (orderId) => db.findBillingOrderByOrderId(orderId),
  markConfirmed: (orderId, paymentKey) => db.markBillingOrderConfirmed(orderId, paymentKey),
  markFailed: (orderId, failureCode) => db.markBillingOrderFailed(orderId, failureCode),
  grantCredits,
});

/** Pull-based settlement of the caller's recent unsettled top-ups through the same confirm. */
const reconcilePendingOrders = createReconcilePendingOrders({
  toss: { getPaymentByOrderId: (orderId) => getTossClient().getPaymentByOrderId(orderId) },
  findUnsettledTopupOrders: (userId, since, limit) =>
    db.findUnsettledTopupOrders(userId, since, limit),
  confirmPayment,
  markFailed: (orderId, failureCode) => db.markBillingOrderFailed(orderId, failureCode),
});

module.exports = { confirmPayment, refundCredits, reconcilePendingOrders, getTossClient };
