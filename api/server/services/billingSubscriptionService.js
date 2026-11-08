const { logger, runAsSystem } = require('@librechat/data-schemas');
const {
  getSubscriptionSettings,
  createSubscriptionService,
  startSubscriptionRenewals,
} = require('@librechat/api');
const { getTossClient } = require('./billingConfirmService');
const db = require('~/models');

/** Wiring only: binds @librechat/api's subscription service to the app's db methods and Toss
 *  client. Returns null when recurring billing is off for this config. */
function getSubscriptionService(appConfig) {
  const settings = getSubscriptionSettings(appConfig);
  if (!settings || !process.env.TOSS_SECRET_KEY) {
    return null;
  }
  return createSubscriptionService({
    toss: {
      issueBillingKey: (args) => getTossClient().issueBillingKey(args),
      chargeBillingKey: (args) => getTossClient().chargeBillingKey(args),
    },
    resolvePlan: settings.resolvePlan,
    policy: settings.policy,
    findSubscription: (userId) => db.findBillingSubscriptionByUser(userId),
    startSubscription: (data) => db.startBillingSubscription(data),
    claimDueSubscription: (now, leaseUntil) => db.claimDueBillingSubscription(now, leaseUntil),
    settleSubscription: (id, fence, patch) => db.settleBillingSubscription(id, fence, patch),
    cancelSubscription: (userId) => db.cancelBillingSubscription(userId),
    createOrder: (data) => db.createBillingOrder(data),
    findOrderByOrderId: (orderId) => db.findBillingOrderByOrderId(orderId),
    markConfirmed: (orderId, paymentKey) => db.markBillingOrderConfirmed(orderId, paymentKey),
    markFailed: (orderId, failureCode) => db.markBillingOrderFailed(orderId, failureCode),
    markCredited: (orderId, txId) => db.markBillingOrderCredited(orderId, txId),
    getBalanceCredits: async (user) =>
      (await db.findBalanceByUser(user, { applyReset: false }))?.tokenCredits ?? 0,
    updateBalance: ({ user, incrementValue }) => db.updateBalance({ user, incrementValue }),
    recordTransaction: async ({ user, rawAmount, orderId }) => {
      /* Ledger row only: the reset is the service's own updateBalance step. */
      await db.createTransaction({
        user,
        tokenType: 'credits',
        context: 'subscriptionCharge',
        rawAmount,
        messageId: orderId,
        balance: { enabled: false },
      });
    },
  });
}

/** Starts the renewal runner from the base config; a no-op while recurring billing is off. */
function startSubscriptionRenewalRunner(appConfig) {
  const service = getSubscriptionService(appConfig);
  if (!service) {
    return null;
  }
  return startSubscriptionRenewals({
    renewDue: service.renewDue,
    intervalMs: getSubscriptionSettings(appConfig).renewalIntervalMs,
    runAsSystem,
    logger,
  });
}

module.exports = { getSubscriptionService, startSubscriptionRenewalRunner };
