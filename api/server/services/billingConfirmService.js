const { createTossClient, createGrantCredits, createConfirmPayment } = require('@librechat/api');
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
  updateBalance: ({ user, incrementValue }) => db.updateBalance({ user, incrementValue }),
  recordTransaction: async ({ user, credits, orderId }) => {
    /* Ledger row only: the balance increment is grantCredits' own step, so no `balance` flag
       here (createTransaction would double-add). tokenType 'credits' is priced 1:1. */
    await db.createTransaction({
      user,
      tokenType: 'credits',
      context: 'paymentTopup',
      rawAmount: credits,
      messageId: orderId,
    });
  },
});

const confirmPayment = createConfirmPayment({
  toss: {
    confirmPayment: (args) => getTossClient().confirmPayment(args),
    getPayment: (orderId) => getTossClient().getPayment(orderId),
  },
  findOrderByOrderId: (orderId) => db.findBillingOrderByOrderId(orderId),
  markConfirmed: (orderId, paymentKey) => db.markBillingOrderConfirmed(orderId, paymentKey),
  markFailed: (orderId, failureCode) => db.markBillingOrderFailed(orderId, failureCode),
  grantCredits,
});

module.exports = { confirmPayment, getTossClient };
