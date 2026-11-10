import React from 'react';
import { RecoilRoot } from 'recoil';
import { renderHook } from '@testing-library/react';
import useLocalizedConfig from '../useLocalizedConfig';
import { changeLanguageSafely } from '~/locales/i18n';
import store from '~/store';

afterEach(async () => {
  localStorage.removeItem('lang');
  await changeLanguageSafely('en');
});

it('uses the resolved language for automatic localized configuration', async () => {
  await changeLanguageSafely('ko');
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <RecoilRoot initializeState={({ set }) => set(store.lang, 'auto')}>{children}</RecoilRoot>
  );
  const { result } = renderHook(() => useLocalizedConfig(), { wrapper });

  expect(result.current({ en: 'Welcome', ko: '환영합니다' }, '')).toBe('환영합니다');
});

it('resolves script-specific configuration before its base language', () => {
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <RecoilRoot initializeState={({ set }) => set(store.lang, 'zh-Hant-TW')}>{children}</RecoilRoot>
  );
  const { result } = renderHook(() => useLocalizedConfig(), { wrapper });

  expect(result.current({ 'zh-Hant': '繁體中文', zh: '中文', en: 'English' }, '')).toBe('繁體中文');
});

it('preserves the browser region before the normalized locale in automatic mode', async () => {
  const browserLanguage = jest.spyOn(navigator, 'language', 'get').mockReturnValue('ko-KR');
  await changeLanguageSafely('ko');
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <RecoilRoot initializeState={({ set }) => set(store.lang, 'auto')}>{children}</RecoilRoot>
  );
  const { result } = renderHook(() => useLocalizedConfig(), { wrapper });
  expect(result.current({ en: 'Welcome', 'ko-KR': '환영합니다' }, '')).toBe('환영합니다');
  browserLanguage.mockRestore();
});
