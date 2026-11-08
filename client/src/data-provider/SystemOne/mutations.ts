import { useMutation } from '@tanstack/react-query';
import { dataService, MutationKeys } from 'librechat-data-provider';
import type { TSystemOneRequest, TSystemOneResponse } from 'librechat-data-provider';
import type { UseMutationResult } from '@tanstack/react-query';

/** A decision is computed on demand and cached nowhere, so there is no query to invalidate. */
export const useSystemOneDecision = (): UseMutationResult<
  TSystemOneResponse,
  unknown,
  TSystemOneRequest
> =>
  useMutation([MutationKeys.systemOneDecision], (payload: TSystemOneRequest) =>
    dataService.postSystemOneDecision(payload),
  );
