import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import VoiceView from '../VoiceView';

const mockTranscribe = jest.fn();
const mockSpeak = jest.fn();
let mockEnabled = true;
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: {
      voice: { enabled: mockEnabled, maxInputChars: 4000, maxUploadBytes: 100, timeoutMs: 90000 },
    },
    isLoading: false,
  }),
}));
jest.mock('~/data-provider/Voice', () => ({
  useVoiceTranscription: () => ({ mutateAsync: mockTranscribe, reset: jest.fn() }),
  useVoiceSpeech: () => ({ mutateAsync: mockSpeak, reset: jest.fn() }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useDocumentTitle: () => undefined,
}));
jest.mock('~/hooks/Nav/useDrawerViewport', () => ({ __esModule: true, default: () => false }));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({ __esModule: true, default: () => null }));
const renderView = () =>
  render(
    <MemoryRouter>
      <VoiceView />
    </MemoryRouter>,
  );
beforeEach(() => {
  mockEnabled = true;
  mockTranscribe.mockReset().mockResolvedValue({ text: 'transcribed words' });
  mockSpeak.mockReset().mockResolvedValue(new Blob(['wave'], { type: 'audio/wav' }));
  URL.createObjectURL = jest.fn().mockReturnValue('blob:voice');
  URL.revokeObjectURL = jest.fn();
});
it('sends CPU transcription by default and displays copy/download output', async () => {
  const user = userEvent.setup();
  renderView();
  expect(screen.getByRole('button', { name: 'com_voice_transcribe' })).toBeDisabled();
  await user.upload(
    screen.getByLabelText('com_voice_file'),
    new File(['wav'], 'clip.wav', { type: 'audio/wav' }),
  );
  await user.click(screen.getByRole('button', { name: 'com_voice_transcribe' }));
  await waitFor(() => expect(mockTranscribe).toHaveBeenCalled());
  expect(mockTranscribe.mock.calls[0][0]).toMatchObject({
    device: 'cpu',
    language: 'auto',
    file: expect.any(File),
    signal: expect.any(AbortSignal),
  });
  expect(await screen.findByDisplayValue('transcribed words')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'com_voice_download_text' })).toHaveAttribute(
    'download',
    'transcript.txt',
  );
});
it('sends selected GPU speech and releases audio URL on edits and unmount', async () => {
  const user = userEvent.setup();
  const view = renderView();
  await user.type(screen.getByLabelText('com_voice_input'), 'hello');
  await user.selectOptions(screen.getByLabelText('com_voice_speech_device'), 'gpu');
  await user.click(screen.getByRole('button', { name: 'com_voice_generate' }));
  expect(mockSpeak.mock.calls[0][0]).toMatchObject({
    device: 'gpu',
    language: 'ko',
    input: 'hello',
  });
  expect(await screen.findByRole('link', { name: 'com_voice_download_audio' })).toHaveAttribute(
    'download',
    'speech.wav',
  );
  await user.type(screen.getByLabelText('com_voice_input'), '!');
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:voice');
  expect(screen.queryByRole('link', { name: 'com_voice_download_audio' })).not.toBeInTheDocument();
  view.unmount();
});
it('cancels and ignores late transcription responses', async () => {
  let finish: (value: { text: string }) => void = () => undefined;
  mockTranscribe.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const user = userEvent.setup();
  renderView();
  await user.upload(
    screen.getByLabelText('com_voice_file'),
    new File(['wav'], 'clip.wav', { type: 'audio/wav' }),
  );
  await user.click(screen.getByRole('button', { name: 'com_voice_transcribe' }));
  await user.click(screen.getByRole('button', { name: 'com_voice_cancel' }));
  expect(mockTranscribe.mock.calls[0][0].signal.aborted).toBe(true);
  finish({ text: 'stale transcript' });
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('com_voice_cancelled'));
  expect(screen.queryByDisplayValue('stale transcript')).not.toBeInTheDocument();
});
it('shows safe retryable errors and rejects oversize upload locally', async () => {
  const user = userEvent.setup();
  mockSpeak.mockRejectedValue({ code: 'timeout', message: 'secret provider detail' });
  renderView();
  await user.type(screen.getByLabelText('com_voice_input'), 'hello');
  await user.click(screen.getByRole('button', { name: 'com_voice_generate' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('com_voice_error_timeout');
  expect(screen.queryByText('secret provider detail')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'com_voice_generate' })).toBeEnabled();
  await user.upload(
    screen.getByLabelText('com_voice_file'),
    new File(['x'.repeat(101)], 'large.wav', { type: 'audio/wav' }),
  );
  expect(
    screen
      .getAllByRole('alert')
      .some((node) => node.textContent?.includes('com_voice_error_too_large')),
  ).toBe(true);
  expect(screen.getByRole('button', { name: 'com_voice_transcribe' })).toBeDisabled();
});
