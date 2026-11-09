import { createContext, useContext, useEffect, useState } from 'react';
import { atom, createStore } from 'jotai';
import type {
  TVoiceDevice,
  TVoiceErrorCode,
  TVoiceSpeech,
  TVoiceTranscription,
  TVoiceTranscript,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';

export type Operation<T> = {
  controller: AbortController | null;
  busy: boolean;
  cancelled: boolean;
  data?: T;
  error?: TVoiceErrorCode;
};

export const idleOperation = <T,>(): Operation<T> => ({
  controller: null,
  busy: false,
  cancelled: false,
});

type VoiceForm = {
  file?: File;
  sttDevice: TVoiceDevice;
  ttsDevice: TVoiceDevice;
  sttLanguage: TVoiceTranscription['language'];
  ttsLanguage: TVoiceSpeech['language'];
  input: string;
};

export const formAtom = atom<VoiceForm>({
  sttDevice: 'cpu',
  ttsDevice: 'cpu',
  sttLanguage: 'auto',
  ttsLanguage: 'ko',
  input: '',
});
export const transcriptionAtom = atom(idleOperation<TVoiceTranscript>());
export const speechAtom = atom(idleOperation<Blob>());

const SessionContext = createContext<ReturnType<typeof createStore> | null>(null);

/** The authenticated shell owns the store; route changes only release view resources. */
export function VoiceSessionProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createStore);
  useEffect(
    () => () => {
      const transcription = store.get(transcriptionAtom).controller;
      const speech = store.get(speechAtom).controller;
      store.set(transcriptionAtom, idleOperation());
      store.set(speechAtom, idleOperation());
      store.set(formAtom, formAtom.init);
      transcription?.abort();
      speech?.abort();
    },
    [store],
  );
  return <SessionContext.Provider value={store}>{children}</SessionContext.Provider>;
}

export function useVoiceStore() {
  const store = useContext(SessionContext);
  if (!store) {
    throw new Error('VoiceSessionProvider is required');
  }
  return store;
}
