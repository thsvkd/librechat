import { useMutation } from '@tanstack/react-query';
import { MutationKeys, synthesizeVoice, transcribeVoice } from 'librechat-data-provider';

export const useVoiceTranscription = () =>
  useMutation([MutationKeys.voiceTranscription], transcribeVoice);
export const useVoiceSpeech = () => useMutation([MutationKeys.voiceSpeech], synthesizeVoice);
