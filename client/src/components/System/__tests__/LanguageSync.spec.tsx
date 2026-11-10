import React from 'react';
import Cookies from 'js-cookie';
import userEvent from '@testing-library/user-event';
import { RecoilRoot, useSetRecoilState } from 'recoil';
import { act, render, waitFor } from '@testing-library/react';
import type { TranslationResource } from '~/locales/i18n';
import i18n, {
  __resetLocaleForTests,
  __setLocaleLoaderForTests,
  changeLanguageSafely,
} from '~/locales/i18n';
import LanguageSync from '../LanguageSync';
import store from '~/store';

afterEach(async () => {
  localStorage.removeItem('lang');
  Cookies.remove('lang');
  await changeLanguageSafely('en');
});

it.each([{}, [], 42, null])(
  'recovers a non-string stored language %p as automatic detection',
  async (value) => {
    jest.spyOn(navigator, 'language', 'get').mockReturnValue('ko-KR');
    localStorage.setItem('lang', JSON.stringify(value));
    render(
      <RecoilRoot>
        <LanguageSync />
      </RecoilRoot>,
    );

    await waitFor(() => expect(i18n.language).toBe('ko'));
    expect(localStorage.getItem('lang')).toBe(JSON.stringify('auto'));
    expect(Cookies.get('lang')).toBe('auto');
  },
);

it('follows browser language changes while keeping automatic detection selected', async () => {
  let browserLanguage = 'ko-KR';
  const language = jest
    .spyOn(navigator, 'language', 'get')
    .mockImplementation(() => browserLanguage);
  render(
    <RecoilRoot initializeState={({ set }) => set(store.lang, 'auto')}>
      <LanguageSync />
    </RecoilRoot>,
  );

  await waitFor(() => expect(i18n.language).toBe('ko'));
  browserLanguage = 'ja-JP';
  act(() => window.dispatchEvent(new Event('languagechange')));

  await waitFor(() => expect(i18n.language).toBe('ja'));
  expect(Cookies.get('lang')).toBe('auto');
  expect(document.documentElement.lang).toBe('ja');
  language.mockRestore();
});

it('keeps an explicit language when the browser language changes', async () => {
  render(
    <RecoilRoot initializeState={({ set }) => set(store.lang, 'fr')}>
      <LanguageSync />
    </RecoilRoot>,
  );

  await waitFor(() => expect(i18n.language).toBe('fr'));
  act(() => window.dispatchEvent(new Event('languagechange')));

  expect(i18n.language).toBe('fr');
  expect(Cookies.get('lang')).toBe('fr');
});

it('cancels a pending language switch when returning to the current language', async () => {
  await changeLanguageSafely('en');
  __resetLocaleForTests('sl');
  let resolveLocale!: (value: { default: TranslationResource }) => void;
  const pendingLocale = new Promise<{ default: TranslationResource }>((resolve) => {
    resolveLocale = resolve;
  });
  const loader = jest.fn(() => pendingLocale);
  const restoreLoader = __setLocaleLoaderForTests('sl', loader);
  function ReturnToEnglish() {
    const setLanguage = useSetRecoilState(store.lang);
    return <button aria-label="English" onClick={() => setLanguage('en')} />;
  }
  const user = userEvent.setup();
  const { getByRole } = render(
    <RecoilRoot initializeState={({ set }) => set(store.lang, 'sl')}>
      <LanguageSync />
      <ReturnToEnglish />
    </RecoilRoot>,
  );

  await waitFor(() => expect(loader).toHaveBeenCalledTimes(1));
  await user.click(getByRole('button', { name: 'English' }));
  await act(async () => {
    resolveLocale({ default: { com_nav_language: 'Jezik' } });
    await pendingLocale;
  });

  expect(i18n.language).toBe('en');
  restoreLoader();
  __resetLocaleForTests('sl');
});
