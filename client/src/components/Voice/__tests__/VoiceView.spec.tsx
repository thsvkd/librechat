import React from 'react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { VoiceSessionProvider } from '../session';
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
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  transcribeVoice: (request: object) => mockTranscribe(request),
  synthesizeVoice: (request: object) => mockSpeak(request),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useDocumentTitle: () => undefined,
}));
jest.mock('~/hooks/Nav/useDrawerViewport', () => ({ __esModule: true, default: () => false }));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({ __esModule: true, default: () => null }));
const renderView = () =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          logger: { log: console.log, warn: console.warn, error: () => undefined },
        })
      }
    >
      <MemoryRouter>
        <VoiceSessionProvider>
          <Link to="/">{'voice'}</Link>
          <Link to="/other">{'other'}</Link>
          <Routes>
            <Route path="/" element={<VoiceView />} />
            <Route path="/other" element={<p>{'another page'}</p>} />
          </Routes>
        </VoiceSessionProvider>
      </MemoryRouter>
    </QueryClientProvider>,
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

it('keeps pending transcription and speech, inputs and results across route changes', async () => {
  let finishTranscript!: (value: { text: string }) => void;
  let finishSpeech!: (value: Blob) => void;
  mockTranscribe.mockImplementation(() => new Promise((resolve) => (finishTranscript = resolve)));
  mockSpeak.mockImplementation(() => new Promise((resolve) => (finishSpeech = resolve)));
  const user = userEvent.setup();
  renderView();
  await user.upload(
    screen.getByLabelText('com_voice_file'),
    new File(['wav'], 'clip.wav', { type: 'audio/wav' }),
  );
  await user.selectOptions(screen.getByLabelText('com_voice_transcription_device'), 'gpu');
  await user.type(screen.getByLabelText('com_voice_input'), 'hello');
  await user.selectOptions(screen.getByLabelText('com_voice_speech_device'), 'gpu');
  await user.click(screen.getByRole('button', { name: 'com_voice_transcribe' }));
  await user.click(screen.getByRole('button', { name: 'com_voice_generate' }));
  await user.click(screen.getByRole('link', { name: 'other' }));
  expect(mockTranscribe.mock.calls[0][0].signal.aborted).toBe(false);
  expect(mockSpeak.mock.calls[0][0].signal.aborted).toBe(false);
  await user.click(screen.getByRole('link', { name: 'voice' }));
  expect(screen.getAllByRole('status')).toHaveLength(2);
  expect(screen.getByLabelText('com_voice_input')).toHaveValue('hello');
  expect(screen.getByLabelText('com_voice_transcription_device')).toHaveValue('gpu');
  expect(screen.getByLabelText('com_voice_speech_device')).toHaveValue('gpu');
  await user.click(screen.getByRole('link', { name: 'other' }));
  await act(async () => {
    finishTranscript({ text: 'completed while away' });
    finishSpeech(new Blob(['wave'], { type: 'audio/wav' }));
  });
  await user.click(screen.getByRole('link', { name: 'voice' }));
  expect(screen.getByDisplayValue('completed while away')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'com_voice_download_audio' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'com_voice_transcribe' })).toBeEnabled();
  expect(screen.getByText('clip.wav')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'com_voice_remove_file' }));
  expect(screen.queryByDisplayValue('completed while away')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'com_voice_transcribe' })).toBeDisabled();
});

it('cancels after returning and ignores a late response when retrying', async () => {
  let finishOld!: (value: { text: string }) => void;
  let finishNew!: (value: { text: string }) => void;
  mockTranscribe
    .mockImplementationOnce(() => new Promise((resolve) => (finishOld = resolve)))
    .mockImplementationOnce(() => new Promise((resolve) => (finishNew = resolve)));
  const user = userEvent.setup();
  renderView();
  await user.upload(
    screen.getByLabelText('com_voice_file'),
    new File(['wav'], 'clip.wav', { type: 'audio/wav' }),
  );
  await user.click(screen.getByRole('button', { name: 'com_voice_transcribe' }));
  await user.click(screen.getByRole('link', { name: 'other' }));
  await user.click(screen.getByRole('link', { name: 'voice' }));
  await user.click(screen.getByRole('button', { name: 'com_voice_cancel' }));
  expect(mockTranscribe.mock.calls[0][0].signal.aborted).toBe(true);
  await user.click(screen.getByRole('button', { name: 'com_voice_transcribe' }));
  await act(async () => finishOld({ text: 'stale transcript' }));
  expect(screen.queryByDisplayValue('stale transcript')).not.toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('com_voice_processing');
  await act(async () => finishNew({ text: 'new transcript' }));
  expect(screen.getByDisplayValue('new transcript')).toBeInTheDocument();
});

it('restores a safe failure received while away and allows retrying speech', async () => {
  let fail!: (reason: object) => void;
  mockSpeak.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
  const user = userEvent.setup();
  renderView();
  await user.type(screen.getByLabelText('com_voice_input'), 'hello');
  await user.click(screen.getByRole('button', { name: 'com_voice_generate' }));
  await user.click(screen.getByRole('link', { name: 'other' }));
  await act(async () => fail({ code: 'timeout', message: 'secret provider detail' }));
  await user.click(screen.getByRole('link', { name: 'voice' }));
  expect(screen.getByRole('alert')).toHaveTextContent('com_voice_error_timeout');
  expect(screen.queryByText('secret provider detail')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'com_voice_generate' }));
  expect(await screen.findByRole('link', { name: 'com_voice_download_audio' })).toBeInTheDocument();
});

it('aborts pending work at session teardown and starts the next session empty', async () => {
  let finishTranscript!: (value: { text: string }) => void;
  let finishSpeech!: (value: Blob) => void;
  mockTranscribe.mockImplementation(() => new Promise((resolve) => (finishTranscript = resolve)));
  mockSpeak.mockImplementation(() => new Promise((resolve) => (finishSpeech = resolve)));
  const user = userEvent.setup();
  const view = renderView();
  await user.upload(
    screen.getByLabelText('com_voice_file'),
    new File(['wav'], 'private.wav', { type: 'audio/wav' }),
  );
  await user.type(screen.getByLabelText('com_voice_input'), 'private text');
  await user.click(screen.getByRole('button', { name: 'com_voice_transcribe' }));
  await user.click(screen.getByRole('button', { name: 'com_voice_generate' }));
  await user.click(screen.getByRole('link', { name: 'other' }));
  view.unmount();
  expect(mockTranscribe.mock.calls[0][0].signal.aborted).toBe(true);
  expect(mockSpeak.mock.calls[0][0].signal.aborted).toBe(true);
  await act(async () => {
    finishTranscript({ text: 'private transcript' });
    finishSpeech(new Blob(['private wave'], { type: 'audio/wav' }));
  });
  renderView();
  expect(screen.getByLabelText('com_voice_input')).toHaveValue('');
  expect(screen.getByRole('button', { name: 'com_voice_transcribe' })).toBeDisabled();
  expect(screen.queryByDisplayValue('private transcript')).not.toBeInTheDocument();
  expect(screen.queryByText('private.wav')).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'com_voice_download_audio' })).not.toBeInTheDocument();
});
