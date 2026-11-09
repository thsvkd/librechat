import { useAtomValue } from 'jotai';
import type { TVoiceErrorCode } from 'librechat-data-provider';
import type { PrimitiveAtom } from 'jotai';
import type { Operation } from './session';
import { idleOperation, useVoiceStore } from './session';

const ERROR_CODES = new Set<TVoiceErrorCode>([
  'invalid_request',
  'too_large',
  'disabled',
  'busy',
  'timeout',
  'unavailable',
]);

function errorCode(error: unknown): TVoiceErrorCode {
  const code = (error as { code?: TVoiceErrorCode } | null)?.code;
  return code && ERROR_CODES.has(code) ? code : 'unavailable';
}

/** Only explicit cancellation, replacement or session teardown stops a request. */
export function useOperation<T>(state: PrimitiveAtom<Operation<T>>) {
  const store = useVoiceStore();
  const operation = useAtomValue(state, { store });
  const clear = () => {
    const controller = store.get(state).controller;
    store.set(state, idleOperation());
    controller?.abort();
  };
  const cancel = () => {
    clear();
    store.set(state, { ...idleOperation<T>(), cancelled: true });
  };
  const run = async (request: (signal: AbortSignal) => Promise<T>) => {
    clear();
    const controller = new AbortController();
    store.set(state, { controller, busy: true, cancelled: false });
    try {
      const data = await request(controller.signal);
      if (store.get(state).controller === controller) {
        store.set(state, { ...idleOperation<T>(), data });
      }
    } catch (failure) {
      if (store.get(state).controller === controller) {
        store.set(state, { ...idleOperation<T>(), error: errorCode(failure) });
      }
    }
  };
  const setError = (error: TVoiceErrorCode) => store.set(state, { ...idleOperation<T>(), error });
  return { ...operation, clear, cancel, run, setError };
}
