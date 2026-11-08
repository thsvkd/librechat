import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TopUp } from '../BillingControls';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/hooks/useBalanceSummary', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('~/components/Balance', () => ({ __esModule: true, default: () => null }));
jest.mock('../../SettingsTabs/Balance/AutoRefillSettings', () => ({
  __esModule: true,
  default: () => null,
}));
/* The stub keeps the real dialog root that TopUpDialog owns, so a trigger rendered outside it
   fails here the way it did in the browser. */
jest.mock('~/components/Billing/TopUpDialog', () => {
  const { OGDialog, OGDialogContent, OGDialogTitle } = jest.requireActual('@librechat/client');
  const title = 'top-up dialog';
  return {
    __esModule: true,
    default: ({
      open,
      onOpenChange,
      triggerRef,
    }: {
      open: boolean;
      onOpenChange: (open: boolean) => void;
      triggerRef?: React.RefObject<HTMLElement | null>;
    }) => (
      <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
        <OGDialogContent>
          <OGDialogTitle>{title}</OGDialogTitle>
        </OGDialogContent>
      </OGDialog>
    ),
  };
});

describe('TopUp', () => {
  it('renders outside any Dialog and opens the payment dialog from its button', () => {
    render(<TopUp />);

    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_billing_top_up' }));

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('top-up dialog')).toBeInTheDocument();
  });

  it('returns focus to the button when the dialog closes', async () => {
    render(<TopUp />);
    const opener = screen.getByRole('button', { name: 'com_ui_billing_top_up' });

    fireEvent.click(opener);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(opener).toHaveFocus());
  });
});
