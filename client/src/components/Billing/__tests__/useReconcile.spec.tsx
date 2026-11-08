import React from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import type { NavigateFunction } from 'react-router-dom';
import type { ReactNode } from 'react';
import useReconcile, { BillingReconcile } from '../useReconcile';

const mockReconcile = jest.fn();
const mockShowToast = jest.fn();

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      reconcileBillingOrders: (...args: unknown[]) => mockReconcile(...args),
    },
  };
});

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

function setup(initialActive: boolean) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const hook = renderHook(({ active }) => useReconcile(active), {
    wrapper,
    initialProps: { active: initialActive },
  });
  return { ...hook, invalidate };
}

beforeEach(() => {
  mockReconcile.mockReset();
  mockShowToast.mockReset();
});

describe('useReconcile', () => {
  it('reconciles once while active, refreshes the balance and says so when credits arrived', async () => {
    mockReconcile.mockResolvedValue({ checked: 1, credited: 1 });
    const { rerender, invalidate } = setup(true);
    rerender({ active: true });

    await waitFor(() => expect(mockShowToast).toHaveBeenCalledTimes(1));
    expect(mockReconcile).toHaveBeenCalledTimes(1);
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Payment complete', status: 'success' }),
    );
    expect(invalidate).toHaveBeenCalledWith({ queryKey: [QueryKeys.balance] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: [QueryKeys.billingOrders] });
  });

  it('leaves the balance and the screen alone when nothing was credited', async () => {
    mockReconcile.mockResolvedValue({ checked: 2, credited: 0 });
    const { invalidate } = setup(true);

    await waitFor(() => expect(mockReconcile).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invalidate).not.toHaveBeenCalled();
    expect(mockShowToast).not.toHaveBeenCalled();
  });

  it('stays quiet when the call fails', async () => {
    mockReconcile.mockRejectedValue(new Error('network'));
    const { invalidate } = setup(true);

    await waitFor(() => expect(mockReconcile).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockShowToast).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('waits while inactive and reconciles again each time it turns active', async () => {
    mockReconcile.mockResolvedValue({ checked: 0, credited: 0 });
    const { rerender } = setup(false);
    expect(mockReconcile).not.toHaveBeenCalled();

    rerender({ active: true });
    await waitFor(() => expect(mockReconcile).toHaveBeenCalledTimes(1));
    rerender({ active: false });
    rerender({ active: true });
    await waitFor(() => expect(mockReconcile).toHaveBeenCalledTimes(2));
  });
});

describe('BillingReconcile', () => {
  function renderAt(path: string) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const nav: { current: NavigateFunction | null } = { current: null };
    function CaptureNavigate() {
      nav.current = useNavigate();
      return null;
    }
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[path]}>
          <CaptureNavigate />
          <BillingReconcile />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return (to: string) => act(() => nav.current?.(to));
  }

  beforeEach(() => mockReconcile.mockResolvedValue({ checked: 0, credited: 0 }));

  it('reconciles once on an app page and not again while moving between app pages', async () => {
    const go = renderAt('/c/new');
    await waitFor(() => expect(mockReconcile).toHaveBeenCalledTimes(1));
    go('/c/abc');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockReconcile).toHaveBeenCalledTimes(1);
  });

  it('stays off on a billing page, which owns its confirm, and runs once the user leaves it', async () => {
    const go = renderAt('/billing/success?paymentKey=pk&orderId=lc_1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockReconcile).not.toHaveBeenCalled();

    go('/c/new');
    await waitFor(() => expect(mockReconcile).toHaveBeenCalledTimes(1));
  });
});
