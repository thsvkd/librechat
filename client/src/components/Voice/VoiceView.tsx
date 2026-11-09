import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { Button, Input, Spinner, Textarea } from '@librechat/client';
import type { TVoiceDevice, TVoiceErrorCode } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useVoiceTranscription, useVoiceSpeech } from '~/data-provider/Voice';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import DeviceSelect from '~/components/Media/DeviceSelect';
import { useDocumentTitle, useLocalize } from '~/hooks';
import { useGetStartupConfig } from '~/data-provider';

const ERROR_KEYS: Record<TVoiceErrorCode, TranslationKeys> = {
  invalid_request: 'com_voice_error_invalid_request',
  too_large: 'com_voice_error_too_large',
  disabled: 'com_voice_error_disabled',
  busy: 'com_voice_error_busy',
  timeout: 'com_voice_error_timeout',
  unavailable: 'com_voice_error_unavailable',
};
function errorKey(error: unknown): TranslationKeys {
  const code = (error as { code?: string } | null)?.code;
  return code && Object.hasOwn(ERROR_KEYS, code)
    ? ERROR_KEYS[code as TVoiceErrorCode]
    : ERROR_KEYS.unavailable;
}
/** A cancelled or replaced request cannot publish a late result. */
function useOperation<T>() {
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState<T>();
  const [error, setError] = useState<TranslationKeys>();
  const [cancelled, setCancelled] = useState(false);
  useEffect(
    () => () => {
      const controller = active.current;
      active.current = null;
      controller?.abort();
    },
    [],
  );
  const clear = () => {
    const controller = active.current;
    active.current = null;
    controller?.abort();
    setBusy(false);
    setData(undefined);
    setError(undefined);
    setCancelled(false);
  };
  const cancel = () => {
    clear();
    setCancelled(true);
  };
  const run = async (request: (signal: AbortSignal) => Promise<T>) => {
    clear();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    try {
      const result = await request(controller.signal);
      if (active.current === controller) {
        setData(result);
      }
    } catch (failure) {
      if (active.current === controller) {
        setError(errorKey(failure));
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  };
  return { busy, data, error, cancelled, clear, cancel, run, setError };
}
function useObjectURL(blob?: Blob) {
  const [url, setURL] = useState<string>();
  useEffect(() => {
    if (!blob) {
      setURL(undefined);
      return;
    }
    const next = URL.createObjectURL(blob);
    setURL(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  return url;
}
const selectClass =
  'rounded-lg border border-border-light bg-surface-primary ps-3 pe-8 py-2 text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-primary';

export default function VoiceView() {
  const localize = useLocalize();
  const id = useId();
  const isSmallScreen = useDrawerViewport();
  const { data: startup, isLoading } = useGetStartupConfig();
  const transcription = useVoiceTranscription();
  const speech = useVoiceSpeech();
  const stt = useOperation<{ text: string }>();
  const tts = useOperation<Blob>();
  const [file, setFile] = useState<File>();
  const inputRef = useRef<HTMLInputElement>(null);
  const [sttDevice, setSttDevice] = useState<TVoiceDevice>('cpu');
  const [ttsDevice, setTtsDevice] = useState<TVoiceDevice>('cpu');
  const [sttLanguage, setSttLanguage] = useState<'auto' | 'ko' | 'en'>('auto');
  const [ttsLanguage, setTtsLanguage] = useState<'ko' | 'en'>('ko');
  const [input, setInput] = useState('');
  const [copyState, setCopyState] = useState<'copied' | 'failed'>();
  const textBlob = useMemo(
    () => (stt.data ? new Blob([stt.data.text], { type: 'text/plain;charset=utf-8' }) : undefined),
    [stt.data],
  );
  const textURL = useObjectURL(textBlob);
  const audioURL = useObjectURL(tts.data);
  useDocumentTitle(`${localize('com_voice_title')} | LibreChat`);
  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner />
        <span className="sr-only">{localize('com_ui_loading')}</span>
      </div>
    );
  }
  if (!startup?.voice?.enabled) {
    return <Navigate to="/c/new" replace />;
  }
  const maxUploadBytes = startup.voice.maxUploadBytes ?? 95 * 1024 * 1024;
  const maxInputChars = startup.voice.maxInputChars ?? 4000;
  const resetSTT = () => {
    stt.clear();
    transcription.reset();
    setCopyState(undefined);
  };
  const resetTTS = () => {
    tts.clear();
    speech.reset();
  };
  const removeFile = () => {
    resetSTT();
    setFile(undefined);
    if (inputRef.current) {
      inputRef.current.value = '';
    }
  };
  const actions = (operation: typeof stt | typeof tts) => (
    <>
      {operation.busy && (
        <>
          <Spinner className="size-4" />
          <span role="status">{localize('com_voice_processing')}</span>
          <Button variant="outline" onClick={operation.cancel}>
            {localize('com_voice_cancel')}
          </Button>
        </>
      )}
      {operation.cancelled && <p role="status">{localize('com_voice_cancelled')}</p>}
      {operation.error && (
        <p role="alert" className="text-text-primary">
          {localize(operation.error)}
        </p>
      )}
    </>
  );
  return (
    <div className="bg-surface-primary-alt text-text-primary flex h-full w-full flex-col">
      <header className="border-border-light flex items-center gap-3 border-b px-4 py-3">
        {isSmallScreen && <OpenSidebar />}
        <h1 className="text-lg font-semibold">{localize('com_voice_title')}</h1>
      </header>
      <main className="flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="mx-auto max-w-5xl space-y-5">
          <p className="text-text-secondary text-sm">{localize('com_voice_description')}</p>
          <p className="text-text-secondary text-sm">
            {localize('com_voice_timeout_help', {
              seconds: Math.round((startup.voice.timeoutMs ?? 90000) / 1000),
            })}
          </p>
          <div className="grid gap-6 lg:grid-cols-2">
            <section
              aria-labelledby={`${id}-stt-title`}
              className="border-border-light bg-surface-primary space-y-4 rounded-xl border p-4"
            >
              <h2 id={`${id}-stt-title`} className="text-lg font-medium">
                {localize('com_voice_transcription')}
              </h2>
              <fieldset disabled={stt.busy} className="space-y-4">
                <div className="flex flex-wrap gap-4">
                  <div className="flex flex-col gap-1">
                    <label htmlFor={`${id}-stt-device`}>
                      {localize('com_voice_transcription_device')}
                    </label>
                    <DeviceSelect
                      id={`${id}-stt-device`}
                      value={sttDevice}
                      onChange={(value) => {
                        resetSTT();
                        setSttDevice(value);
                      }}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor={`${id}-stt-language`}>{localize('com_voice_language')}</label>
                    <select
                      id={`${id}-stt-language`}
                      className={selectClass}
                      value={sttLanguage}
                      onChange={(event) => {
                        const value = event.target.value;
                        if (value === 'auto' || value === 'ko' || value === 'en') {
                          resetSTT();
                          setSttLanguage(value);
                        }
                      }}
                    >
                      <option value="auto">{localize('com_voice_auto')}</option>
                      <option value="ko">{localize('com_voice_korean')}</option>
                      <option value="en">{localize('com_voice_english')}</option>
                    </select>
                  </div>
                </div>
                <div className="space-y-2">
                  <label htmlFor={`${id}-file`} className="block">
                    {localize('com_voice_file')}
                  </label>
                  <Input
                    id={`${id}-file`}
                    ref={inputRef}
                    type="file"
                    accept="audio/*,video/mp4,video/webm"
                    aria-describedby={`${id}-limit`}
                    onChange={(event) => {
                      resetSTT();
                      const selected = event.target.files?.[0];
                      if (selected && (selected.size > maxUploadBytes || selected.size === 0)) {
                        setFile(undefined);
                        event.target.value = '';
                        stt.setError(ERROR_KEYS.too_large);
                        return;
                      }
                      setFile(selected);
                    }}
                  />
                  <p id={`${id}-limit`} className="text-text-secondary text-sm">
                    {localize('com_voice_upload_limit', {
                      mb: Math.round(maxUploadBytes / 1024 / 1024),
                    })}
                  </p>
                  {file && (
                    <Button variant="outline" onClick={removeFile}>
                      {localize('com_voice_remove_file')}
                    </Button>
                  )}
                </div>
              </fieldset>
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  disabled={!file || stt.busy}
                  onClick={() => {
                    if (file) {
                      setCopyState(undefined);
                      void stt.run((signal) =>
                        transcription.mutateAsync({
                          file,
                          device: sttDevice,
                          language: sttLanguage,
                          signal,
                        }),
                      );
                    }
                  }}
                >
                  {localize('com_voice_transcribe')}
                </Button>
                {actions(stt)}
              </div>
              {stt.data && (
                <div className="space-y-3">
                  <label htmlFor={`${id}-transcript`}>{localize('com_voice_transcript')}</label>
                  <Textarea id={`${id}-transcript`} value={stt.data.text} readOnly rows={8} />
                  <div className="flex flex-wrap items-center gap-3">
                    <Button
                      variant="outline"
                      onClick={() => {
                        if (!navigator.clipboard) {
                          setCopyState('failed');
                          return;
                        }
                        void navigator.clipboard
                          .writeText(stt.data!.text)
                          .then(() => setCopyState('copied'))
                          .catch(() => setCopyState('failed'));
                      }}
                    >
                      {localize('com_voice_copy')}
                    </Button>
                    {textURL && (
                      <a className="underline" href={textURL} download="transcript.txt">
                        {localize('com_voice_download_text')}
                      </a>
                    )}
                  </div>
                  {copyState && (
                    <p role="status">
                      {localize(
                        copyState === 'copied' ? 'com_voice_copied' : 'com_voice_copy_failed',
                      )}
                    </p>
                  )}
                </div>
              )}
            </section>
            <section
              aria-labelledby={`${id}-tts-title`}
              className="border-border-light bg-surface-primary space-y-4 rounded-xl border p-4"
            >
              <h2 id={`${id}-tts-title`} className="text-lg font-medium">
                {localize('com_voice_speech')}
              </h2>
              <fieldset disabled={tts.busy} className="space-y-4">
                <div className="flex flex-wrap gap-4">
                  <div className="flex flex-col gap-1">
                    <label htmlFor={`${id}-tts-device`}>
                      {localize('com_voice_speech_device')}
                    </label>
                    <DeviceSelect
                      id={`${id}-tts-device`}
                      value={ttsDevice}
                      onChange={(value) => {
                        resetTTS();
                        setTtsDevice(value);
                      }}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor={`${id}-tts-language`}>{localize('com_voice_language')}</label>
                    <select
                      id={`${id}-tts-language`}
                      className={selectClass}
                      value={ttsLanguage}
                      onChange={(event) => {
                        const value = event.target.value;
                        if (value === 'ko' || value === 'en') {
                          resetTTS();
                          setTtsLanguage(value);
                        }
                      }}
                    >
                      <option value="ko">{localize('com_voice_korean')}</option>
                      <option value="en">{localize('com_voice_english')}</option>
                    </select>
                  </div>
                </div>
                <div className="space-y-2">
                  <label htmlFor={`${id}-input`}>{localize('com_voice_input')}</label>
                  <Textarea
                    id={`${id}-input`}
                    rows={8}
                    maxLength={maxInputChars}
                    value={input}
                    onChange={(event) => {
                      resetTTS();
                      setInput(event.target.value);
                    }}
                    aria-describedby={`${id}-chars`}
                  />
                  <p id={`${id}-chars`} className="text-text-secondary text-sm">
                    {localize('com_voice_char_limit', { count: input.length, max: maxInputChars })}
                  </p>
                </div>
              </fieldset>
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  disabled={!input.trim() || tts.busy}
                  onClick={() => {
                    void tts.run((signal) =>
                      speech.mutateAsync({
                        input,
                        language: ttsLanguage,
                        device: ttsDevice,
                        signal,
                      }),
                    );
                  }}
                >
                  {localize('com_voice_generate')}
                </Button>
                {actions(tts)}
              </div>
              {audioURL && (
                <div className="space-y-3">
                  {/* The labeled text input supplies the transcript for generated speech. */}
                  {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
                  <audio
                    aria-describedby={`${id}-input`}
                    aria-label={localize('com_voice_audio')}
                    controls
                    src={audioURL}
                    className="w-full"
                  />
                  <a className="underline" href={audioURL} download="speech.wav">
                    {localize('com_voice_download_audio')}
                  </a>
                </div>
              )}
            </section>
          </div>
        </div>
      </main>
    </div>
  );
}
