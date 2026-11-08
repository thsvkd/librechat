const { createSetBalanceConfig } = require('@librechat/api');
const { findBalanceByUser, upsertBalanceFields } = require('~/models');
const { getAppConfig } = require('~/server/services/Config');

/** Wiring only: the ensure logic is `createSetBalanceConfig` in @librechat/api, which
 *  initializes a missing balance record from `balance.startBalance` and syncs refill policy.
 *  A paid account whose balance row was deleted (or predates the balance feature) gets it back
 *  on next login instead of being billed against a phantom empty record. */
const ensureBalance = createSetBalanceConfig({
  getAppConfig,
  findBalanceByUser,
  upsertBalanceFields,
});

/** `POST /api/user/balance/ensure` — re-initializes the caller's balance from config and
 *  returns the current record, so a payment return path can show a live figure even when the
 *  user logged in before this deployment enabled `balance`. */
async function ensureBalanceController(req, res) {
  await ensureBalance(req, res, async () => {
    const balanceLocals = res.locals || {};
    if (balanceLocals.balanceConfigEnabled === false) {
      return res.status(200).json({ enabled: false });
    }
    /* `req.user.id` is a virtual getter on the Mongoose document; on plain objects (tests,
       proxied session users) it can be undefined and would poison the userId every downstream
       read/write is keyed by. The serialized id or _id are the trustworthy forms. */
    const userId = req.user?.id ?? req.user?._id?.toString();
    const balanceData =
      balanceLocals.balanceData ?? (await findBalanceByUser(userId, { applyReset: true }));
    if (!balanceData) {
      return res.status(500).json({ code: 'balance_unavailable' });
    }
    const { _id: _, ...result } = balanceData;
    return res.status(200).json({ enabled: true, balance: result });
  });
}

module.exports = ensureBalanceController;
