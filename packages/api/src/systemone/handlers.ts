import { logger } from '@librechat/data-schemas';
import {
  extractEnvVariable,
  systemOneConfigSchema,
  systemOneRequestSchema,
  systemOneResponseSchema,
} from 'librechat-data-provider';
import type { TSystemOneErrorCode } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ServerRequest } from '~/types';
import { getSafeErrorMetadata } from '~/utils/errors';

type SystemOneHandlerDeps = {
  fetch: typeof globalThis.fetch;
};

const STATUS: Record<TSystemOneErrorCode, number> = {
  invalid_request: 400,
  too_long: 413,
  disabled: 404,
  busy: 429,
  timeout: 504,
  unavailable: 502,
};

/** The body carries only a stable code: the service's own text never reaches the client. */
function fail(res: Response, code: TSystemOneErrorCode): void {
  res.status(STATUS[code]).json({ code });
}

function isTimeout(error: unknown): boolean {
  const name = typeof error === 'object' && error != null ? (error as { name?: unknown }).name : '';
  return name === 'TimeoutError' || name === 'AbortError';
}

function upstreamFailure(status: number): TSystemOneErrorCode {
  if (status === 400 || status === 422) {
    return 'invalid_request';
  }
  return status === 429 ? 'busy' : 'unavailable';
}

export function createSystemOneHandler({ fetch }: SystemOneHandlerDeps) {
  return async (req: ServerRequest, res: Response): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ message: 'Authentication required' });
      return;
    }
    /** The merged config is partial, so the schema supplies the defaults a missing field needs. */
    const loaded = systemOneConfigSchema.safeParse(req.config?.systemOne ?? {});
    const config = loaded.success ? loaded.data : undefined;
    if (config?.enabled !== true || !config.baseURL) {
      fail(res, 'disabled');
      return;
    }

    const parsed = systemOneRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      fail(res, 'invalid_request');
      return;
    }
    if (parsed.data.state.length > config.maxStateChars) {
      fail(res, 'too_long');
      return;
    }

    const baseURL = extractEnvVariable(config.baseURL).replace(/\/+$/, '');
    if (!URL.canParse(baseURL)) {
      logger.warn('[SystemOne] systemOne.baseURL is not a URL once environment references resolve');
      fail(res, 'unavailable');
      return;
    }

    const apiKey = config.apiKey ? extractEnvVariable(config.apiKey) : undefined;
    try {
      /** `redirect: 'error'` keeps the bearer key from following a redirect to another host. */
      const upstream = await fetch(`${baseURL}/v1/decisions`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(parsed.data),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      if (!upstream.ok) {
        logger.warn('[SystemOne] Decision service refused the request', {
          status: upstream.status,
        });
        fail(res, upstreamFailure(upstream.status));
        return;
      }

      const answer = systemOneResponseSchema.safeParse(await upstream.json());
      if (!answer.success) {
        logger.warn('[SystemOne] Decision service returned an unexpected answer');
        fail(res, 'unavailable');
        return;
      }
      res.json(answer.data);
    } catch (error) {
      logger.warn('[SystemOne] Decision request failed', getSafeErrorMetadata(error));
      fail(res, isTimeout(error) ? 'timeout' : 'unavailable');
    }
  };
}
