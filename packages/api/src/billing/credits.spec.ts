import { createGrantCredits } from './credits';

type BalanceDoc = { tokenCredits: number };

describe('createGrantCredits', () => {
  const baseOrder = {
    orderId: 'lc_order1',
    userId: 'user1',
    credits: 900000,
    amountKrw: 5000,
    status: 'confirmed',
  };

  const makeDeps = (opts?: { creditedTxId?: string | null; balance?: BalanceDoc | null }) => {
    const calls: unknown[] = [];
    return {
      calls,
      deps: {
        markCredited: jest.fn(async (orderId: string, txId: string) => {
          calls.push(['markCredited', orderId, txId]);
          return opts?.creditedTxId === undefined ? true : opts.creditedTxId === null;
        }),
        updateBalance: jest.fn(
          async ({ user, incrementValue }: { user: string; incrementValue: number }) => {
            calls.push(['updateBalance', user, incrementValue]);
            return { tokenCredits: (opts?.balance?.tokenCredits ?? 0) + incrementValue };
          },
        ),
        recordTransaction: jest.fn(async () => undefined),
        releaseCredit: jest.fn(async () => true),
      },
    };
  };

  it('grants once and records the payment context', async () => {
    const { deps, calls } = makeDeps();
    const grant = createGrantCredits(deps);
    const result = await grant({ order: baseOrder as never });

    expect(result).toMatchObject({ ok: true, credited: 900000 });
    expect(calls).toEqual([
      ['markCredited', 'lc_order1', expect.stringMatching(/^[0-9a-f]{24}$/)],
      ['updateBalance', 'user1', 900000],
    ]);
    expect(deps.recordTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'user1', credits: 900000, context: 'paymentTopup' }),
    );
  });

  it('is a no-op when the order was already credited (webhook replay)', async () => {
    const { deps, calls } = makeDeps({ creditedTxId: 'tx-earlier' });
    const grant = createGrantCredits(deps);
    const result = await grant({ order: baseOrder as never });

    expect(result).toEqual({ ok: true, alreadyCredited: true });
    expect(calls).toEqual([['markCredited', 'lc_order1', expect.any(String)]]);
    expect(deps.updateBalance).not.toHaveBeenCalled();
  });

  it('replays the first grant when confirm and webhook race', async () => {
    // First markCredited loses the atomic transition; the order now carries a tx id.
    const updateBalance = jest.fn().mockResolvedValue({ tokenCredits: 900000 });
    const grant = createGrantCredits({
      markCredited: jest
        .fn()
        .mockResolvedValueOnce(false) // we lost the race
        .mockResolvedValueOnce(true), // re-read finds our own winner state is not ours
      updateBalance,
      recordTransaction: jest.fn().mockResolvedValue('tx1'),
      releaseCredit: jest.fn(),
    });

    const result = await grant({ order: baseOrder as never });
    // A lost transition must never credit; the winner did.
    expect(result).toEqual({ ok: true, alreadyCredited: true });
    expect(updateBalance).not.toHaveBeenCalled();
  });

  it('refuses to credit a non-confirmed order', async () => {
    const { deps } = makeDeps();
    const grant = createGrantCredits(deps);
    await expect(
      grant({ order: { ...baseOrder, status: 'pending' } as never }),
    ).resolves.toMatchObject({ ok: false, code: 'order_not_confirmable' });
    expect(deps.markCredited).not.toHaveBeenCalled();
  });

  it('surfaces a balance failure as an operational error after releasing its own fence', async () => {
    const markCredited = jest.fn().mockResolvedValue(true);
    const releaseCredit = jest.fn().mockResolvedValue(true);
    const grant = createGrantCredits({
      markCredited,
      updateBalance: jest.fn().mockRejectedValue(new Error('mongo down')),
      recordTransaction: jest.fn(),
      releaseCredit,
    });
    await expect(grant({ order: baseOrder as never })).rejects.toThrow('mongo down');
    expect(releaseCredit).toHaveBeenCalledWith('lc_order1', markCredited.mock.calls[0][1]);
  });
});
