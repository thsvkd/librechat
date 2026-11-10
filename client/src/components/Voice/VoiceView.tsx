import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useAtom } from 'jotai';
import { Navigate } from 'react-router-dom';
import { Button, Spinner, Textarea, fieldControl } from '@librechat/client';
import type { TVoiceErrorCode } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { formAtom, speechAtom, transcriptionAtom, useVoiceStore } from './session';
import { useVoiceTranscription, useVoiceSpeech } from '~/data-provider/Voice';
import DeviceSelect from '~/components/Media/DeviceSelect';
import { useDocumentTitle, useLocalize } from '~/hooks';
import { useGetStartupConfig } from '~/data-provider';
import Workspace from '~/components/Media/Workspace';
import Upload from '~/components/Media/Upload';
import { useOperation } from './operation';

const ERROR_KEYS: Record<TVoiceErrorCode, TranslationKeys> = {
  invalid_request: 'com_voice_error_invalid_request',
  too_large: 'com_voice_error_too_large',
  disabled: 'com_voice_error_disabled',
  busy: 'com_voice_error_busy',
  timeout: 'com_voice_error_timeout',
  unavailable: 'com_voice_error_unavailable',
};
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

export default function VoiceView() {
  const localize = useLocalize();
  const id = useId();
  const { data: startup, isLoading } = useGetStartupConfig();
  const transcription = useVoiceTranscription();
  const speech = useVoiceSpeech();
  const stt = useOperation(transcriptionAtom);
  const tts = useOperation(speechAtom);
  const [form, setForm] = useAtom(formAtom, { store: useVoiceStore() });
  const { file, sttDevice, ttsDevice, sttLanguage, ttsLanguage, input } = form;
  const inputRef = useRef<HTMLInputElement>(null);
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
    setForm((previous) => ({ ...previous, file: undefined }));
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
          {localize(ERROR_KEYS[operation.error])}
        </p>
      )}
    </>
  );
  return (
    <Workspace title={localize('com_voice_title')} description={localize('com_voice_description')}>
      <p className="text-text-secondary text-sm">
        {localize('com_voice_timeout_help', {
          seconds: Math.round((startup.voice.timeoutMs ?? 90000) / 1000),
        })}
      </p>
      <div className="grid items-start gap-6 lg:grid-cols-2">
        <section
          aria-labelledby={`${id}-stt-title`}
          className="border-border-light bg-surface-primary min-w-0 space-y-6 rounded-xl border p-4 sm:p-6"
        >
          <h2 id={`${id}-stt-title`} className="text-base font-medium">
            {localize('com_voice_transcription')}
          </h2>
          <fieldset disabled={stt.busy} className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="flex min-w-0 flex-col gap-2 text-sm font-medium">
                <label htmlFor={`${id}-stt-device`}>
                  {localize('com_voice_transcription_device')}
                </label>
                <DeviceSelect
                  id={`${id}-stt-device`}
                  value={sttDevice}
                  onChange={(value) => {
                    resetSTT();
                    setForm((previous) => ({ ...previous, sttDevice: value }));
                  }}
                />
              </div>
              <div className="flex min-w-0 flex-col gap-2 text-sm font-medium">
                <label htmlFor={`${id}-stt-language`}>{localize('com_voice_language')}</label>
                <select
                  id={`${id}-stt-language`}
                  className={fieldControl}
                  value={sttLanguage}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (value === 'auto' || value === 'ko' || value === 'en') {
                      resetSTT();
                      setForm((previous) => ({ ...previous, sttLanguage: value }));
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
              <label htmlFor={`${id}-file`} className="block text-sm font-medium">
                {localize('com_voice_file')}
              </label>
              <Upload
                id={`${id}-file`}
                inputRef={inputRef}
                buttonLabel={localize('com_ui_select_file')}
                accept="audio/*,video/mp4,video/webm"
                aria-describedby={`${id}-limit`}
                onChange={(event) => {
                  resetSTT();
                  const selected = event.target.files?.[0];
                  if (selected && (selected.size > maxUploadBytes || selected.size === 0)) {
                    setForm((previous) => ({ ...previous, file: undefined }));
                    event.target.value = '';
                    stt.setError('too_large');
                    return;
                  }
                  setForm((previous) => ({ ...previous, file: selected }));
                }}
              />
              <p id={`${id}-limit`} className="text-text-secondary text-sm">
                {localize('com_voice_upload_limit', {
                  mb: Math.round(maxUploadBytes / 1024 / 1024),
                })}
              </p>
              {file && (
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-text-secondary text-sm break-all">{file.name}</span>
                  <Button variant="outline" onClick={removeFile}>
                    {localize('com_voice_remove_file')}
                  </Button>
                </div>
              )}
            </div>
          </fieldset>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="submit"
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
          <p aria-live="polite" aria-atomic="true" className="sr-only">
            {stt.data ? localize('com_voice_transcription_complete') : ''}
          </p>
          {stt.data && (
            <div
              className="border-border-light space-y-3 border-t pt-6"
              role="region"
              aria-label={localize('com_voice_transcript')}
            >
              <label htmlFor={`${id}-transcript`} className="text-sm font-medium">
                {localize('com_voice_transcript')}
              </label>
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
                  {localize(copyState === 'copied' ? 'com_voice_copied' : 'com_voice_copy_failed')}
                </p>
              )}
            </div>
          )}
        </section>
        <section
          aria-labelledby={`${id}-tts-title`}
          className="border-border-light bg-surface-primary min-w-0 space-y-6 rounded-xl border p-4 sm:p-6"
        >
          <h2 id={`${id}-tts-title`} className="text-base font-medium">
            {localize('com_voice_speech')}
          </h2>
          <fieldset disabled={tts.busy} className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="flex min-w-0 flex-col gap-2 text-sm font-medium">
                <label htmlFor={`${id}-tts-device`}>{localize('com_voice_speech_device')}</label>
                <DeviceSelect
                  id={`${id}-tts-device`}
                  value={ttsDevice}
                  onChange={(value) => {
                    resetTTS();
                    setForm((previous) => ({ ...previous, ttsDevice: value }));
                  }}
                />
              </div>
              <div className="flex min-w-0 flex-col gap-2 text-sm font-medium">
                <label htmlFor={`${id}-tts-language`}>{localize('com_voice_language')}</label>
                <select
                  id={`${id}-tts-language`}
                  className={fieldControl}
                  value={ttsLanguage}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (value === 'ko' || value === 'en') {
                      resetTTS();
                      setForm((previous) => ({ ...previous, ttsLanguage: value }));
                    }
                  }}
                >
                  <option value="ko">{localize('com_voice_korean')}</option>
                  <option value="en">{localize('com_voice_english')}</option>
                </select>
              </div>
            </div>
            <div className="space-y-2">
              <label htmlFor={`${id}-input`} className="text-sm font-medium">
                {localize('com_voice_input')}
              </label>
              <Textarea
                id={`${id}-input`}
                rows={8}
                maxLength={maxInputChars}
                value={input}
                onChange={(event) => {
                  resetTTS();
                  const input = event.target.value;
                  setForm((previous) => ({ ...previous, input }));
                }}
                aria-describedby={`${id}-chars`}
              />
              <p id={`${id}-chars`} className="text-text-secondary text-xs tabular-nums">
                {localize('com_voice_char_limit', { count: input.length, max: maxInputChars })}
              </p>
            </div>
          </fieldset>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="submit"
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
          <p aria-live="polite" aria-atomic="true" className="sr-only">
            {audioURL ? localize('com_voice_speech_complete') : ''}
          </p>
          {audioURL && (
            <div
              className="border-border-light space-y-3 border-t pt-6"
              role="region"
              aria-label={localize('com_voice_audio')}
            >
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
    </Workspace>
  );
}
