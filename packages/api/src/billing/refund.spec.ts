import type { TossCancelResult, TossClient } from './toss';
import { createRefundCredits, unusedCreditsForCancel } from './refund';

describe('unusedCreditsForCancel', () => {
  const order = { credits: 900_000, amountKrw: 5_000 };
  const view = (o: { credits: number; amountKrw: number; canceledAmountKrw?: number }) =>
    ({ _id: 'x', orderId: 'x', userId: 'x', status: 'credited', ...o }) as never;

  it('maps a full cancel to the whole grant', () => {
    expect(unusedCreditsForCancel(view({ ...order, canceledAmountKrw: 0 }), 5_000)).toBe(900_000);
  });

  it('maps a partial cancel proportionally and floors', () => {
    expect(unusedCreditsForCancel(view({ ...order, canceledAmountKrw: 0 }), 1_000)).toBe(180_000);
    /* 1 KRW of a 5000 KRW order is 180 credits exactly; a third of that rounds down. */
    expect(unusedCreditsForCancel(view({ ...order, canceledAmountKrw: 0 }), 3_000)).toBe(540_000);
  });

  it('counts only what a previous cancel did not already cover', () => {
    /* 2000 already canceled (360k credits), another 1000 now: recover only the new 1/5. */
    expect(unusedCreditsForCancel(view({ ...order, canceledAmountKrw: 2_000 }), 1_000)).toBe(
      180_000,
    );
  });

  it('clamps at the order price and ignores junk', () => {
    expect(unusedCreditsForCancel(view({ ...order, canceledAmountKrw: 4_000 }), 5_000)).toBe(
      180_000,
    );
    expect(unusedCreditsForCancel(view({ ...order, canceledAmountKrw: 5_000 }), 1_000)).toBe(0);
    expect(unusedCreditsForCancel(view({ ...order, canceledAmountKrw: -3 }), 1_000)).toBe(180_000);
    expect(unusedCreditsForCancel(view({ credits: 0, amountKrw: 5_000 }), 5_000)).toBe(0);
    expect(unusedCreditsForCancel(view({ credits: 100, amountKrw: 0 }), 5_000)).toBe(0);
  });
});

describe('createRefundCredits', () => {
  const creditedOrder = {
    _id: 'order1',
    orderId: 'lc_order1',
    userId: 'user1',
    credits: 900_000,
    amountKrw: 5_000,
    status: 'credited',
    paymentKey: 'pk_1',
    canceledAmountKrw: 0,
  } as const;

  const makeDeps = (opts?: {
    order?: Record<string, unknown> | null;
    cancelResult?: TossCancelResult;
    fresh?: Record<string, unknown> | null;
    winsFence?: boolean;
  }) => {
    const calls: unknown[] = [];
    return {
      calls,
      deps: {
        toss: {
          cancelPayment: jest.fn(
            async (args: Parameters<TossClient['cancelPayment']>[0]): Promise<TossCancelResult> => {
              calls.push(['cancelPayment', args]);
              return opts?.cancelResult ?? { ok: true, status: 'CANCELED', canceledAmount: 5_000 };
            },
          ),
        },
        findOrderByOrderId: jest.fn(async () => {
          if (opts?.order === null) {
            return null;
          }
          return (opts?.order ?? creditedOrder) as never;
        }),
        addCanceledAmount: jest.fn(async (orderId: string, amount: number) => {
          calls.push(['addCanceledAmount', orderId, amount]);
          return (opts?.fresh ?? { ...creditedOrder, canceledAmountKrw: amount }) as never;
        }),
        claimRecovery: jest.fn(async (orderId: string, txId: string) => {
          calls.push(['claimRecovery', orderId, txId]);
          return opts?.winsFence ?? true;
        }),
        updateBalance: jest.fn(async ({ user, incrementValue }: Record<string, unknown>) => {
          calls.push(['updateBalance', user, incrementValue]);
          return {};
        }),
        recordRefundAudit: jest.fn(async () => undefined),
      },
    };
  };

  it('cancels, fences, and claws back the full grant in order', async () => {
    const { deps, calls } = makeDeps();
    const refund = createRefundCredits(deps);
    const result = await refund({ orderId: 'lc_order1', cancelReason: 'webhook_cancellation' });

    expect(result).toEqual({ ok: true, status: 'recovered', recovered: 900_000 });
    expect(deps.toss.cancelPayment).toHaveBeenCalledWith({
      paymentKey: 'pk_1',
      cancelReason: 'webhook_cancellation',
    });
    expect(calls).toEqual([
      ['cancelPayment', expect.any(Object)],
      ['addCanceledAmount', 'lc_order1', 5_000],
      ['claimRecovery', 'lc_order1', expect.any(String)],
      ['updateBalance', 'user1', -900_000],
    ]);
    expect(deps.recordRefundAudit).toHaveBeenCalledWith({
      user: 'user1',
      credits: 900_000,
      orderId: 'lc_order1',
    });
  });

  it('recovers only the proportional part of a partial cancel', async () => {
    const { deps } = makeDeps({
      cancelResult: { ok: true, status: 'PARTIAL_CANCELED', canceledAmount: 1_000 },
    });
    const refund = createRefundCredits(deps);
    const result = await refund({
      orderId: 'lc_order1',
      cancelAmountKrw: 1_000,
      cancelReason: 'webhook_partial_cancel',
    });

    expect(result).toEqual({ ok: true, status: 'recovered', recovered: 180_000 });
    expect(deps.toss.cancelPayment).toHaveBeenCalledWith({
      paymentKey: 'pk_1',
      cancelReason: 'webhook_partial_cancel',
      cancelAmount: 1_000,
    });
    expect(deps.updateBalance).toHaveBeenCalledWith({ user: 'user1', incrementValue: -180_000 });
  });

  it('replays without touching the balance when the fence was claimed', async () => {
    const { deps, calls } = makeDeps({ winsFence: false });
    const refund = createRefundCredits(deps);
    const result = await refund({ orderId: 'lc_order1', cancelReason: 'webhook_cancellation' });

    expect(result).toEqual({ ok: true, status: 'already_recovered' });
    expect(calls).toEqual([
      ['cancelPayment', expect.any(Object)],
      ['addCanceledAmount', 'lc_order1', 5_000],
      ['claimRecovery', 'lc_order1', expect.any(String)],
    ]);
    expect(deps.updateBalance).not.toHaveBeenCalled();
  });

  it('recovers nothing when the order was never credited', async () => {
    const { deps } = makeDeps({ order: { ...creditedOrder, status: 'pending', paymentKey: null } });
    const refund = createRefundCredits(deps);
    const result = await refund({ orderId: 'lc_order1', cancelReason: 'webhook_cancellation' });

    expect(result).toEqual({ ok: true, status: 'no_credits_to_recover' });
    expect(deps.toss.cancelPayment).not.toHaveBeenCalled();
    expect(deps.updateBalance).not.toHaveBeenCalled();
  });

  it('recovers nothing when the cancel covers no whole credits', async () => {
    const { deps } = makeDeps({
      order: { ...creditedOrder, credits: 100 },
      cancelResult: { ok: true, status: 'PARTIAL_CANCELED', canceledAmount: 1 },
    });
    const refund = createRefundCredits(deps);
    const result = await refund({
      orderId: 'lc_order1',
      cancelAmountKrw: 1,
      cancelReason: 'webhook_partial_cancel',
    });

    expect(result).toEqual({ ok: true, status: 'no_credits_to_recover' });
    expect(deps.claimRecovery).not.toHaveBeenCalled();
  });

  it('leaves everything untouched on a Toss transport failure', async () => {
    const { deps, calls } = makeDeps({ cancelResult: { ok: false, code: 'network' } });
    const refund = createRefundCredits(deps);
    const result = await refund({ orderId: 'lc_order1', cancelReason: 'webhook_cancellation' });

    expect(result).toEqual({ ok: false, code: 'toss_unavailable' });
    expect(calls).toEqual([['cancelPayment', expect.any(Object)]]);
    expect(deps.addCanceledAmount).not.toHaveBeenCalled();
  });

  it('surfaces a Toss refusal without mutating the order', async () => {
    const { deps } = makeDeps({ cancelResult: { ok: false, code: 'rejected', status: 400 } });
    const refund = createRefundCredits(deps);
    const result = await refund({ orderId: 'lc_order1', cancelReason: 'webhook_cancellation' });

    expect(result).toEqual({ ok: false, code: 'cancel_rejected', tossStatus: 400 });
    expect(deps.addCanceledAmount).not.toHaveBeenCalled();
  });

  it('returns order_not_found for an unknown order', async () => {
    const { deps } = makeDeps({ order: null });
    const refund = createRefundCredits(deps);
    const result = await refund({ orderId: 'nope', cancelReason: 'webhook_cancellation' });

    expect(result).toEqual({ ok: false, code: 'order_not_found' });
  });
});
