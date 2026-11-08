import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TBillingStartupConfig } from 'librechat-data-provider';
import TopUpDialog from '../TopUpDialog';

const mockStartup = jest.fn();
const mockCreateOrder = jest.fn();
const mockRequestPayment = jest.fn();
const mockSubscription = jest.fn(() => ({ data: undefined as unknown }));
const mockReconcile = jest.fn();

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup() }),
  useCreateBillingOrderMutation: () => ({ mutateAsync: (args: unknown) => mockCreateOrder(args) }),
  useGetBillingSubscriptionQuery: () => mockSubscription(),
  useReconcileBillingMutation: () => ({ mutate: mockReconcile }),
}));

jest.mock('~/utils/tossPayments', () => ({
  ...jest.requireActual('~/utils/tossPayments'),
  requestTossPayment: (args: unknown) => mockRequestPayment(args),
}));

jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ user: { username: 'Tester' } }),
}));

const billing: TBillingStartupConfig = {
  clientKey: 'ck_test_public',
  plans: [
    { planId: 'topup_5k', kind: 'topup', amountKrw: 5000, credits: 900000 },
    { planId: 'premium_monthly', kind: 'subscription', amountKrw: 9900, credits: 2000000 },
  ],
};

function renderDialog() {
  return render(<TopUpDialog open onOpenChange={jest.fn()} />);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockStartup.mockReturnValue({ billing });
});

describe('TopUpDialog', () => {
  it('settles unreturned top-ups when it opens, and not while closed', () => {
    const { rerender } = render(<TopUpDialog open={false} onOpenChange={jest.fn()} />);
    expect(mockReconcile).not.toHaveBeenCalled();

    rerender(<TopUpDialog open onOpenChange={jest.fn()} />);
    expect(mockReconcile).toHaveBeenCalledTimes(1);
  });

  it('lists the configured plans with their server prices', () => {
    renderDialog();

    expect(screen.getByText('₩5,000')).toBeInTheDocument();
    expect(screen.getByText('₩9,900')).toBeInTheDocument();
    expect(screen.getByText('900,000 credits')).toBeInTheDocument();
  });

  it('creates the order and opens the Toss window with the server-issued orderId', async () => {
    mockCreateOrder.mockResolvedValue({
      orderId: 'lc_user_123_tail',
      planId: 'topup_5k',
      amountKrw: 5000,
      credits: 900000,
    });
    /* The real requestPayment navigates away; resolving stands in for a dismissed window. */
    mockRequestPayment.mockResolvedValue(undefined);
    renderDialog();

    fireEvent.click(screen.getByText('₩5,000'));

    await waitFor(() => expect(mockCreateOrder).toHaveBeenCalledWith({ planId: 'topup_5k' }));
    expect(mockRequestPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        clientKey: 'ck_test_public',
        request: expect.objectContaining({
          amount: 5000,
          orderId: 'lc_user_123_tail',
          customerName: 'Tester',
        }),
      }),
    );
    const callArgs = (
      mockRequestPayment.mock.calls as unknown as Array<
        [{ request: { successUrl: string; failUrl: string } }]
      >
    )[0][0];
    expect(callArgs.request.successUrl).toMatch(/\/billing\/success$/);
    expect(callArgs.request.failUrl).toMatch(/\/billing\/fail$/);
  });

  it('shows a localized failure without leaking the error when order creation fails', async () => {
    mockCreateOrder.mockRejectedValue(new Error('mongo down: secret collection'));
    renderDialog();

    fireEvent.click(screen.getByText('₩5,000'));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't start the payment");
    expect(alert.textContent).not.toContain('mongo');
    expect(mockRequestPayment).not.toHaveBeenCalled();
  });

  it('shows the no-plans state when the catalog is empty', () => {
    mockStartup.mockReturnValue({ billing: { clientKey: 'ck', plans: [] } });
    renderDialog();

    expect(screen.getByText('No plans are available right now.')).toBeInTheDocument();
  });

  it('leaves subscription plans to the Subscription panel when recurring billing is on', () => {
    mockStartup.mockReturnValue({ billing: { ...billing, subscriptions: true } });
    renderDialog();

    expect(screen.getByText('₩5,000')).toBeInTheDocument();
    expect(screen.queryByText('₩9,900')).not.toBeInTheDocument();
  });

  it('warns an active subscriber that renewals replace bought credits', () => {
    mockStartup.mockReturnValue({ billing: { ...billing, subscriptions: true } });
    mockSubscription.mockReturnValue({
      data: { subscription: { status: 'active' }, customerKey: 'c' },
    });
    renderDialog();

    expect(screen.getByRole('note')).toHaveTextContent('your next renewal replaces your balance');
  });

  it('shows no subscriber notice to someone without a live subscription', () => {
    mockStartup.mockReturnValue({ billing: { ...billing, subscriptions: true } });
    mockSubscription.mockReturnValue({
      data: { subscription: { status: 'canceled' }, customerKey: 'c' },
    });
    renderDialog();

    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });
});
