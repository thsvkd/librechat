import 'test/matchMedia.mock';
import React from 'react';
import Cookies from 'js-cookie';
import { RecoilRoot } from 'recoil';
import { render, screen, waitFor } from '@testing-library/react';
import { clickDropdown } from 'test/dropdown';
import { LangSetting } from '../controls';
import store from '~/store';

it('keeps automatic language detection selected and persisted', async () => {
  localStorage.removeItem('lang');
  Cookies.remove('lang');
  render(
    <RecoilRoot initializeState={({ set }) => set(store.lang, 'en-US')}>
      <LangSetting />
    </RecoilRoot>,
  );

  await clickDropdown(screen.getByRole('combobox'));
  await clickDropdown(screen.getByRole('option', { name: 'Auto detect' }));

  await waitFor(() => {
    expect(screen.getByRole('combobox')).toHaveTextContent('Auto detect');
    expect(localStorage.getItem('lang')).toBe(JSON.stringify('auto'));
    expect(Cookies.get('lang')).toBe('auto');
  });
  localStorage.removeItem('lang');
  Cookies.remove('lang');
});
