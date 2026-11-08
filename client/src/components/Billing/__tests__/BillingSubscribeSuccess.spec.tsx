import { render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { BillingSubscribeSuccess } from '../BillingRedirect';

const mockStart = jest.fn();

jest.mock('~/data-provider', () => ({
  useConfirmBillingPaymentMutation: () => ({ mutateAsync: jest.fn() }),
  useStartBillingSubscriptionMutation: () => ({ mutateAsync: (args: unknown) => mockStart(args) }),
}));

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

function renderAt(search: string) {
  return render(
    <MemoryRouter initialEntries={[`/billing/subscribe/success${search}`]}>
      <BillingSubscribeSuccess />
      <LocationProbe />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('BillingSubscribeSuccess', () => {
  it('starts the subscription with the redirect keys and shows success', async () => {
    mockStart.mockResolvedValue({ subscription: { status: 'active' } });
    renderAt('?planId=premium_monthly&authKey=auth_1&customerKey=lc-user%3D1');

    expect(screen.getByText('Setting up your subscription…')).toBeInTheDocument();
    expect(await screen.findByText('Subscription started')).toBeInTheDocument();
    expect(mockStart).toHaveBeenCalledWith({
      planId: 'premium_monthly',
      authKey: 'auth_1',
      customerKey: 'lc-user=1',
    });
  });

  it('maps a declined first charge to its localized reason, not provider text', async () => {
    mockStart.mockRejectedValue({
      response: { data: { ok: false, code: 'charge_rejected', message: '한도 초과 카드' } },
    });
    renderAt('?planId=premium_monthly&authKey=auth_1&customerKey=c');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The card was declined, so no subscription was started.');
    expect(alert.textContent).not.toContain('한도');
  });

  it('fails without calling the server when the redirect lacks its keys', async () => {
    renderAt('?planId=premium_monthly');

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Something went wrong. Please try again.',
    );
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('strips the single-use keys from the URL before posting them', async () => {
    mockStart.mockResolvedValue({ subscription: { status: 'active' } });
    renderAt('?planId=premium_monthly&authKey=auth_secret&customerKey=c');

    expect(await screen.findByText('Subscription started')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/billing\/subscribe\/success$/);
    expect(mockStart).toHaveBeenCalledWith(expect.objectContaining({ authKey: 'auth_secret' }));
  });

  it('explains a reused card registration', async () => {
    mockStart.mockRejectedValue({ response: { data: { code: 'auth_key_reused' } } });
    renderAt('?planId=premium_monthly&authKey=auth_1&customerKey=c');

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This card registration was already used.',
    );
  });
});
