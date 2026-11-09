import type {
  TVoiceSpeech,
  TVoiceTranscription,
  TVoiceTranscript,
  TVoiceErrorCode,
} from './types/voice';
import { apiBaseUrl } from './api-endpoints';
import request from './request';

export class VoiceError extends Error {
  constructor(readonly code: TVoiceErrorCode) {
    super(code);
  }
}
async function check(response: Response): Promise<void> {
  if (response.ok) {
    return;
  }
  const payload = (await response.json().catch(() => null)) as { code?: string } | null;
  const codes: TVoiceErrorCode[] = [
    'invalid_request',
    'too_large',
    'disabled',
    'busy',
    'timeout',
    'unavailable',
  ];
  const code = codes.find((value) => value === payload?.code) ?? 'unavailable';
  throw new VoiceError(code);
}
export async function transcribeVoice({
  file,
  signal,
  ...options
}: TVoiceTranscription & { file: File; signal: AbortSignal }): Promise<TVoiceTranscript> {
  const body = new FormData();
  body.set('file', file);
  body.set('device', options.device);
  body.set('language', options.language);
  const response = await request.authenticatedFetch(`${apiBaseUrl()}/api/voice/transcriptions`, {
    method: 'POST',
    body,
    signal,
  });
  await check(response);
  return response.json();
}
export async function synthesizeVoice({
  signal,
  ...options
}: TVoiceSpeech & { signal: AbortSignal }): Promise<Blob> {
  const response = await request.authenticatedFetch(`${apiBaseUrl()}/api/voice/speech`, {
    method: 'POST',
    body: JSON.stringify(options),
    headers: { 'Content-Type': 'application/json' },
    signal,
  });
  await check(response);
  return response.blob();
}
