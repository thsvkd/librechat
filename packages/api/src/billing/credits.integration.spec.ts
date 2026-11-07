import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';
import { createGrantCredits } from './credits';

let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

/** The real data-schemas methods behind the two credit-writing deps, so the atomic-transition
 *  guard is tested against actual Mongoose semantics, not a mock. */
function realDeps() {
  const methods = createMethods(mongoose) as unknown as {
    updateBalance: (a: {
      user: string;
      incrementValue: number;
    }) => Promise<{ tokenCredits: number }>;
    findBalanceByUser: (u: string) => Promise<{ tokenCredits: number } | null>;
  };

  return {
    methods,
    deps: {
      /** Same conditional transition the data-schemas billing method will run. */
      markCredited: async (orderId: string, transactionId: string) => {
        const Order = mongoose.models.billingOrder as mongoose.Model<{
          _id: string;
          status: string;
          creditedTxId?: string | null;
        }>;
        const won = await Order.findOneAndUpdate(
          { _id: orderId, status: 'confirmed', creditedTxId: null },
          { $set: { status: 'credited', creditedTxId: transactionId } },
          { new: true },
        ).lean();
        return won != null;
      },
      updateBalance: (args: { user: string; incrementValue: number }) =>
        methods.updateBalance(args),
      recordTransaction: async () => undefined,
    },
  };
}

const orderSchema = new mongoose.Schema(
  { _id: String, status: String, creditedTxId: String },
  { _id: false },
);

describe('grantCredits against a real balance store', () => {
  beforeAll(() => {
    mongoose.model('billingOrder', orderSchema, 'billingOrder');
  });

  beforeEach(async () => {
    await mongoose.models.billingOrder.deleteMany({});
    await mongoose.connection.collection('balances').deleteMany({});
  });

  it('credits once and a concurrent second grant sees alreadyCredited', async () => {
    const userId = new mongoose.Types.ObjectId();
    await mongoose.models.billingOrder.create({
      _id: 'order-real',
      status: 'confirmed',
      creditedTxId: null,
    });

    const { deps, methods } = realDeps();
    const grant = createGrantCredits(deps);
    const order = {
      _id: 'order-real',
      orderId: 'lc_order-real',
      userId: userId.toString(),
      credits: 900000,
      amountKrw: 5000,
      status: 'confirmed',
    } as const;

    const [first, second] = await Promise.all([grant({ order }), grant({ order })]);

    const credited = [first, second].filter((r) => r.ok && 'credited' in r);
    const replays = [first, second].filter((r) => r.ok && 'alreadyCredited' in r);
    expect(credited).toHaveLength(1);
    expect(replays).toHaveLength(1);

    const balance = await methods.findBalanceByUser(userId.toString());
    expect(balance?.tokenCredits).toBe(900000);
  });

  it('refuses to credit an order that never reached confirmed', async () => {
    await mongoose.models.billingOrder.create({
      _id: 'order-pending',
      status: 'pending',
      creditedTxId: null,
    });
    const { deps } = realDeps();
    const grant = createGrantCredits(deps);
    const result = await grant({
      order: {
        _id: 'order-pending',
        orderId: 'lc_order-pending',
        userId: new mongoose.Types.ObjectId().toString(),
        credits: 100,
        amountKrw: 1000,
        status: 'pending',
      },
    });
    expect(result).toEqual({ ok: false, code: 'order_not_confirmable' });
  });
});
