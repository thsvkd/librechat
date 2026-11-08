import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TBillingStartupConfig, TBillingSubscription } from 'librechat-data-provider';
import Subscription from '../Subscription';

const mockSubscriptionQuery = jest.fn();
const mockCancel = jest.fn();
const mockCancelState = { isLoading: false };
const mockRequestBillingAuth = jest.fn();

const billing: TBillingStartupConfig = {
  clientKey: 'ck_test_public',
  subscriptions: true,
  plans: [
    { planId: 'topup_5k', kind: 'topup', amountKrw: 5000, credits: 900000 },
    {
      planId: 'premium_monthly',
      kind: 'subscription',
      amountKrw: 9900,
      credits: 2000000,
      periodDays: 31,
    },
  ],
};
const mockStartup = jest.fn(() => ({ billing }));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup() }),
  useGetBillingSubscriptionQuery: () => mockSubscriptionQuery(),
  useCancelBillingSubscriptionMutation: () => ({
    mutate: (...args: unknown[]) => mockCancel(...args),
    ...mockCancelState,
  }),
}));

jest.mock('~/utils/tossPayments', () => ({
  ...jest.requireActual('~/utils/tossPayments'),
  requestTossBillingAuth: (args: unknown) => mockRequestBillingAuth(args),
}));

const active: TBillingSubscription = {
  planId: 'premium_monthly',
  status: 'active',
  periodStart: '2026-11-08T00:00:00.000Z',
  periodEnd: '2026-12-09T00:00:00.000Z',
  graceUntil: null,
  pending: false,
};

function loaded(subscription: TBillingSubscription | null) {
  return { isLoading: false, isError: false, data: { subscription, customerKey: 'lc-user=1' } };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockCancelState.isLoading = false;
  mockStartup.mockReturnValue({ billing });
});

describe('Subscription', () => {
  it('shows a busy skeleton while loading', () => {
    mockSubscriptionQuery.mockReturnValue({ isLoading: true });
    render(<Subscription />);
    expect(screen.getByTestId('subscription-loading')).toHaveAttribute('aria-busy', 'true');
  });

  it('shows a localized failure when the subscription cannot load', () => {
    mockSubscriptionQuery.mockReturnValue({ isLoading: false, isError: true });
    render(<Subscription />);
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load your subscription.");
  });

  it('shows the empty state when no subscription plan is offered', () => {
    mockStartup.mockReturnValue({ billing: { ...billing, plans: [billing.plans[0]] } });
    mockSubscriptionQuery.mockReturnValue(loaded(null));
    render(<Subscription />);
    expect(screen.getByText('No plans are available right now.')).toBeInTheDocument();
  });

  it('lists only subscription plans and opens card registration for the chosen one', async () => {
    mockSubscriptionQuery.mockReturnValue(loaded(null));
    mockRequestBillingAuth.mockResolvedValue(undefined);
    render(<Subscription />);

    expect(screen.getByText('2,000,000 credits every 31 days')).toBeInTheDocument();
    expect(screen.queryByText(/5,000/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));

    await waitFor(() => expect(mockRequestBillingAuth).toHaveBeenCalledTimes(1));
    const [args] = mockRequestBillingAuth.mock.calls[0] as [
      { clientKey: string; customerKey: string; request: { successUrl: string; failUrl: string } },
    ];
    expect(args.clientKey).toBe('ck_test_public');
    expect(args.customerKey).toBe('lc-user=1');
    expect(args.request.successUrl).toMatch(
      /\/billing\/subscribe\/success\?planId=premium_monthly$/,
    );
    expect(args.request.failUrl).toMatch(/\/billing\/fail$/);
  });

  it('reports a card-registration failure without the raw error', async () => {
    mockSubscriptionQuery.mockReturnValue(loaded(null));
    mockRequestBillingAuth.mockRejectedValue(new Error('sdk exploded: ck_secret'));
    render(<Subscription />);

    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't open card registration");
    expect(alert.textContent).not.toContain('sdk exploded');
  });

  it('shows an active subscription and cancels it after confirmation', () => {
    mockSubscriptionQuery.mockReturnValue(loaded(active));
    render(<Subscription />);

    expect(screen.getByText(/Active · renews on/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Subscribe' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));
    expect(screen.getByText('Stop renewing? Credits you already have stay.')).toBeInTheDocument();
    expect(mockCancel).not.toHaveBeenCalled();

    const group = screen.getByRole('group', { name: 'Cancel subscription' });
    fireEvent.click(group.querySelector('button') as HTMLButtonElement);
    expect(mockCancel).toHaveBeenCalledTimes(1);
  });

  it('shows a cancel failure as a localized alert', () => {
    mockSubscriptionQuery.mockReturnValue(loaded(active));
    mockCancel.mockImplementation((_vars, options: { onError: () => void }) => options.onError());
    render(<Subscription />);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));
    const group = screen.getByRole('group', { name: 'Cancel subscription' });
    fireEvent.click(group.querySelector('button') as HTMLButtonElement);

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't cancel the subscription.");
  });

  it('explains a past-due subscription and offers the plans again once canceled', () => {
    mockSubscriptionQuery.mockReturnValue(
      loaded({ ...active, status: 'past_due', graceUntil: '2026-12-16T00:00:00.000Z' }),
    );
    const { unmount } = render(<Subscription />);
    expect(screen.getByText(/Payment failed · we'll keep retrying until/)).toBeInTheDocument();
    unmount();

    mockSubscriptionQuery.mockReturnValue(loaded({ ...active, status: 'canceled' }));
    render(<Subscription />);
    expect(screen.getByText(/Your subscription is canceled/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Subscribe' })).toBeInTheDocument();
  });

  it('discloses before subscribing that renewals replace the balance, top-ups included', () => {
    mockSubscriptionQuery.mockReturnValue(loaded(null));
    render(<Subscription />);

    const notice = screen.getByText(/Unused credits, including purchased top-ups, do not carry/);
    expect(screen.getByRole('button', { name: 'Subscribe' })).toHaveAttribute(
      'aria-describedby',
      notice.id,
    );
  });

  it('shows a pending first payment instead of a renewal date', () => {
    mockSubscriptionQuery.mockReturnValue(loaded({ ...active, periodStart: null, pending: true }));
    render(<Subscription />);

    expect(screen.getByText(/Your first payment is being confirmed/)).toBeInTheDocument();
    expect(screen.queryByText(/renews on/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel subscription' })).not.toBeInTheDocument();
  });

  it('explains a cancel refused because the first payment is still pending', () => {
    mockSubscriptionQuery.mockReturnValue(loaded(active));
    mockCancel.mockImplementation((_vars, options: { onError: (error: unknown) => void }) =>
      options.onError({ response: { data: { code: 'subscription_pending' } } }),
    );
    render(<Subscription />);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));
    const group = screen.getByRole('group', { name: 'Cancel subscription' });
    fireEvent.click(group.querySelector('button') as HTMLButtonElement);

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Your first payment is still being confirmed.',
    );
  });

  it('asks to retry in a moment when a renewal holds the subscription', () => {
    mockSubscriptionQuery.mockReturnValue(loaded(active));
    mockCancel.mockImplementation((_vars, options: { onError: (error: unknown) => void }) =>
      options.onError({ response: { data: { code: 'renewal_in_progress' } } }),
    );
    render(<Subscription />);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));
    const group = screen.getByRole('group', { name: 'Cancel subscription' });
    fireEvent.click(group.querySelector('button') as HTMLButtonElement);

    expect(screen.getByRole('alert')).toHaveTextContent('Try again in a moment.');
  });
});
