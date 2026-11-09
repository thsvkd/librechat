import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { VoiceSessionProvider } from '~/components/Voice/session';
import SystemOneView from '~/components/SystemOne/SystemOneView';
import { changeLanguageSafely } from '~/locales/i18n';
import VoiceView from '~/components/Voice/VoiceView';

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: { systemOneEnabled: true, systemOneDevices: ['cpu', 'gpu'], voice: { enabled: true } },
    isLoading: false,
  }),
  useSystemOneDecision: () => ({ isLoading: false, isError: false, mutate: jest.fn() }),
}));
jest.mock('~/data-provider/Voice', () => ({
  useVoiceTranscription: () => ({ mutateAsync: jest.fn(), reset: jest.fn() }),
  useVoiceSpeech: () => ({ mutateAsync: jest.fn(), reset: jest.fn() }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: jest.requireActual('~/hooks/useLocalize').default,
  useDocumentTitle: () => undefined,
}));
jest.mock('~/hooks/Nav/useDrawerViewport', () => ({ __esModule: true, default: () => false }));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({ __esModule: true, default: () => null }));

beforeEach(async () => {
  await changeLanguageSafely('ko-KR');
});
afterEach(async () => {
  await changeLanguageSafely('en');
});

it('localizes System 1 image, device and object-location controls in Korean', async () => {
  const user = userEvent.setup();
  render(<SystemOneView />, { wrapper: MemoryRouter });
  expect(screen.getByRole('combobox', { name: '처리 장치' })).toHaveValue('cpu');
  expect(screen.getByRole('option', { name: 'CPU (기본값)' })).toBeInTheDocument();
  expect(screen.getByLabelText('이미지')).toBeInTheDocument();
  expect(screen.getByText(/최대 4개/)).toBeInTheDocument();
  await user.click(screen.getByRole('radio', { name: '물체 위치' }));
  await user.click(screen.getByRole('button', { name: '예시 채우기' }));
  expect(screen.getByLabelText('질문')).toHaveValue('영수증 전체');
});

it('localizes Voice controls and interpolated limits in Korean', () => {
  render(
    <MemoryRouter>
      <VoiceSessionProvider>
        <VoiceView />
      </VoiceSessionProvider>
    </MemoryRouter>,
  );
  expect(screen.getByRole('heading', { name: '음성 작업실' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '전사하기' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '음성 생성' })).toBeDisabled();
  expect(screen.getByText(/90초/)).toBeInTheDocument();
  expect(screen.getByText(/95 MiB/)).toBeInTheDocument();
  expect(screen.getByText('0 / 4000자')).toBeInTheDocument();
});
