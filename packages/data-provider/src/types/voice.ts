import { z } from 'zod';

export const voiceDeviceSchema = z.enum(['cpu', 'gpu']).default('cpu');
export const voiceTranscriptionSchema = z
  .object({
    device: voiceDeviceSchema,
    language: z.enum(['auto', 'ko', 'en']).default('auto'),
  })
  .strict();
export const voiceSpeechSchema = z
  .object({
    device: voiceDeviceSchema,
    language: z.enum(['ko', 'en']).default('ko'),
    input: z.string().trim().min(1).max(4000),
  })
  .strict();
export const voiceTranscriptSchema = z.object({ text: z.string() });
export type TVoiceDevice = z.infer<typeof voiceDeviceSchema>;
export type TVoiceSpeech = z.infer<typeof voiceSpeechSchema>;
export type TVoiceTranscription = z.infer<typeof voiceTranscriptionSchema>;
export type TVoiceTranscript = z.infer<typeof voiceTranscriptSchema>;
export type TVoiceErrorCode =
  | 'invalid_request'
  | 'too_large'
  | 'disabled'
  | 'busy'
  | 'timeout'
  | 'unavailable';
