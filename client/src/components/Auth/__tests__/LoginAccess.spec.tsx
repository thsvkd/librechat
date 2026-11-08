/**
 * @jest-environment @happy-dom/jest-environment
 */
import React from 'react';
import { getDefaultStore } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { TStartupConfig } from 'librechat-data-provider';
import { markAccessLoggedOut, accessLoginSettledAtom } from '../access';
import Login from '../Login';

let mockConfig: Partial<TStartupConfig>;
const mockAccessLogin = jest.fn();

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useOutletContext: () => ({ startupConfig: mockConfig }),
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({
    error: undefined,
    setError: jest.fn(),
    login: jest.fn(),
    accessLogin: mockAccessLogin,
  }),
}));
jest.mock('../LoginForm', () => () => <form aria-label="password sign-in" />);

const openidAutoRedirect = {
  serverDomain: 'http://localhost:3080',
  openidLoginEnabled: true,
  openidAutoRedirect: true,
  openidLabel: 'OpenID',
};

const renderLogin = (entry = '/login') =>
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Login />
    </MemoryRouter>,
  );

beforeEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
  sessionStorage.clear();
  getDefaultStore().set(accessLoginSettledAtom, false);
  window.history.replaceState({}, '', '/login');
  mockConfig = { serverDomain: 'http://localhost:3080', emailLoginEnabled: true };
});

it('tries Access sign-in once, holding the OpenID redirect while it runs', async () => {
  mockConfig = { ...mockConfig, ...openidAutoRedirect, accessLoginEnabled: true };
  const { unmount } = renderLogin();

  await waitFor(() => expect(mockAccessLogin).toHaveBeenCalledTimes(1));
  expect(screen.getByRole('status')).toBeInTheDocument();
  expect(window.location.pathname).toBe('/login');

  unmount();
  renderLogin();
  expect(mockAccessLogin).toHaveBeenCalledTimes(1);
});

it('falls back to the usual sign-in when Access refuses, without trying again', async () => {
  mockConfig = { ...mockConfig, ...openidAutoRedirect, accessLoginEnabled: true };
  renderLogin();
  await waitFor(() => expect(mockAccessLogin).toHaveBeenCalledTimes(1));

  const onFailure = mockAccessLogin.mock.calls[0][0] as () => void;
  act(() => onFailure());

  await waitFor(() => expect(window.location.href).toBe('http://localhost:3080/oauth/openid'));
  expect(mockAccessLogin).toHaveBeenCalledTimes(1);
});

it('shows the password form after a refusal when no OpenID redirect is configured', async () => {
  mockConfig = { ...mockConfig, accessLoginEnabled: true };
  renderLogin();
  await waitFor(() => expect(mockAccessLogin).toHaveBeenCalledTimes(1));

  act(() => (mockAccessLogin.mock.calls[0][0] as () => void)());

  expect(await screen.findByRole('form', { name: 'password sign-in' })).toBeInTheDocument();
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
});

it('does not sign straight back in after an explicit logout', () => {
  mockConfig = { ...mockConfig, accessLoginEnabled: true };
  getDefaultStore().set(accessLoginSettledAtom, true);
  renderLogin();

  expect(mockAccessLogin).not.toHaveBeenCalled();
  expect(screen.getByRole('form', { name: 'password sign-in' })).toBeInTheDocument();
});

it('does not try when the page was opened with redirect=false', () => {
  mockConfig = { ...mockConfig, accessLoginEnabled: true };
  renderLogin('/login?redirect=false');

  expect(mockAccessLogin).not.toHaveBeenCalled();
});

it('does nothing new when the server does not offer Access sign-in', () => {
  renderLogin();

  expect(mockAccessLogin).not.toHaveBeenCalled();
  expect(screen.getByRole('form', { name: 'password sign-in' })).toBeInTheDocument();
});

it('does not sign straight back in on a new page load after an explicit logout', () => {
  mockConfig = { ...mockConfig, accessLoginEnabled: true };
  markAccessLoggedOut();
  /** A full page load starts with fresh memory: only the tab's storage remembers the logout. */
  getDefaultStore().set(accessLoginSettledAtom, false);
  const { unmount } = renderLogin();
  unmount();
  renderLogin();

  expect(mockAccessLogin).not.toHaveBeenCalled();
  expect(screen.getAllByRole('form', { name: 'password sign-in' }).length).toBeGreaterThan(0);
});

it('does not send the user back through the OpenID redirect after an explicit logout', () => {
  mockConfig = { ...mockConfig, ...openidAutoRedirect, accessLoginEnabled: true };
  markAccessLoggedOut();
  getDefaultStore().set(accessLoginSettledAtom, true);
  renderLogin();

  expect(mockAccessLogin).not.toHaveBeenCalled();
  expect(screen.getByRole('form', { name: 'password sign-in' })).toBeInTheDocument();
  expect(screen.queryByText('com_ui_redirecting_to_provider')).not.toBeInTheDocument();
});

it('keeps the OpenID redirect after a logout when Access sign-in is not offered', () => {
  mockConfig = { ...mockConfig, ...openidAutoRedirect };
  markAccessLoggedOut();
  renderLogin();

  expect(screen.getByText('com_ui_redirecting_to_provider')).toBeInTheDocument();
});

describe('with session storage unavailable', () => {
  /** Blocked site data: touching `sessionStorage` at all throws. */
  const original = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
  beforeEach(() => {
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get: () => {
        throw new Error('blocked');
      },
    });
  });
  afterEach(() => {
    if (original) {
      Object.defineProperty(window, 'sessionStorage', original);
    } else {
      Reflect.deleteProperty(window, 'sessionStorage');
    }
  });

  it('still tries once and renders', async () => {
    mockConfig = { ...mockConfig, accessLoginEnabled: true };
    renderLogin();
    await waitFor(() => expect(mockAccessLogin).toHaveBeenCalledTimes(1));
  });

  it('falls back to the in-memory logout flag', () => {
    mockConfig = { ...mockConfig, accessLoginEnabled: true };
    markAccessLoggedOut();
    getDefaultStore().set(accessLoginSettledAtom, true);
    renderLogin();

    expect(mockAccessLogin).not.toHaveBeenCalled();
    expect(screen.getByRole('form', { name: 'password sign-in' })).toBeInTheDocument();
  });
});
