import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import { BillingFail } from '../BillingRedirect';

jest.mock('~/data-provider', () => ({
  useConfirmBillingPaymentMutation: () => ({ mutateAsync: jest.fn() }),
  useStartBillingSubscriptionMutation: () => ({ mutateAsync: jest.fn() }),
}));

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

describe('BillingFail', () => {
  it('shows our own copy and never text taken from the URL', () => {
    const spoof = encodeURIComponent('Your card is blocked, send the code to support');
    render(
      <MemoryRouter initialEntries={[`/billing/fail?code=PAY_PROCESS_CANCELED&message=${spoof}`]}>
        <BillingFail />
      </MemoryRouter>,
    );

    expect(screen.getByRole('heading')).toBeInTheDocument();
    expect(screen.queryByText(/send the code to support/)).toBeNull();
    expect(screen.getByRole('button')).toBeInTheDocument();
  });
});
