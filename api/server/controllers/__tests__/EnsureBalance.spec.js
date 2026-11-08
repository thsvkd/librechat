jest.mock('~/models', () => ({
  findBalanceByUser: jest.fn(),
  upsertBalanceFields: jest.fn(),
}));

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(),
}));

/* The controller only needs requireJwtAuth's type; pulling the whole middleware barrel drags the
   agent initialization graph into a focused controller test. */
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (_req, _res, next) => next(),
}));

const express = require('express');
const request = require('supertest');
const { getAppConfig } = require('~/server/services/Config');
const { findBalanceByUser, upsertBalanceFields } = require('~/models');

const ensureBalanceController = require('../EnsureBalance');

function createApp(user) {
  const app = express();
  app.use((req, _res, next) => {
    req.user = user;
    next();
  });
  app.post('/api/user/balance/ensure', ensureBalanceController);
  return app;
}

/* `id` is a getter, like the Mongoose document virtual the real request carries: reading it twice
   must not depend on call order, which is what a plain property would let the test assume. */
const userId = '64a000000000000000000001';
const user = {
  _id: userId,
  role: 'USER',
  get id() {
    return userId;
  },
};

describe('POST /api/user/balance/ensure', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    /* The middleware merges CHECK_BALANCE/START_BALANCE into the yaml config, so a developer's
       environment must not decide what the tested config means. */
    delete process.env.CHECK_BALANCE;
    delete process.env.START_BALANCE;
  });

  it('creates the missing balance from config and returns it', async () => {
    getAppConfig.mockResolvedValue({ balance: { enabled: true, startBalance: 20000 } });
    findBalanceByUser.mockResolvedValueOnce(null); // the sync inside createSetBalanceConfig finds nothing
    upsertBalanceFields.mockResolvedValueOnce({ _id: 'b1', tokenCredits: 20000 });

    const res = await request(createApp(user)).post('/api/user/balance/ensure');

    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(true);
    expect(res.body.balance.tokenCredits).toBe(20000);
    expect(res.body.balance._id).toBeUndefined();
  });

  it('reports an existing record without writing', async () => {
    getAppConfig.mockResolvedValue({ balance: { enabled: true, startBalance: 20000 } });
    findBalanceByUser.mockResolvedValue({ _id: 'b1', tokenCredits: 5000 });

    const res = await request(createApp(user)).post('/api/user/balance/ensure');

    expect(res.status).toBe(200);
    expect(res.body.balance.tokenCredits).toBe(5000);
    expect(upsertBalanceFields).not.toHaveBeenCalled();
  });

  it('reports disabled without touching the store when balance is off', async () => {
    getAppConfig.mockResolvedValue({ balance: { enabled: false } });

    const res = await request(createApp(user)).post('/api/user/balance/ensure');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: false });
    expect(findBalanceByUser).not.toHaveBeenCalled();
  });

  it('fails with a stable code when no record can be produced', async () => {
    getAppConfig.mockResolvedValue({ balance: { enabled: true, startBalance: 20000 } });
    findBalanceByUser.mockResolvedValue(null);
    /* The sync writes through upsertBalanceFields with insert-only credits; a store that keeps
       handing back nothing must surface as balance_unavailable, never an empty success. */
    upsertBalanceFields.mockResolvedValue(null);

    const res = await request(createApp(user)).post('/api/user/balance/ensure');

    expect(upsertBalanceFields).toHaveBeenCalledWith(
      userId,
      { user: userId },
      { tokenCredits: 20000 },
    );
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('balance_unavailable');
  });
});
