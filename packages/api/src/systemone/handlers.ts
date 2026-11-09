import { logger } from '@librechat/data-schemas';
import { systemOneRequestSchema, systemOneResponseSchema } from 'librechat-data-provider';
import type { TSystemOneErrorCode } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ServerRequest } from '~/types';
import { isAddressAllowed, isSSRFTarget, resolveHostnameSSRF } from '~/auth';
import { getSafeErrorMetadata } from '~/utils/errors';
import { resolveSystemOne } from './config';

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
    const resolution = resolveSystemOne(req.config?.systemOne);
    if (!resolution.ok) {
      if (resolution.error.code === 'disabled') {
        fail(res, 'disabled');
        return;
      }
      logger.warn(
        `[SystemOne] Not usable: ${resolution.error.code} (check systemOne in librechat.yaml)`,
      );
      fail(res, 'unavailable');
      return;
    }
    const config = resolution.value;

    const parsed = systemOneRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      fail(res, 'invalid_request');
      return;
    }
    if (parsed.data.state.length > config.maxStateChars) {
      fail(res, 'too_long');
      return;
    }
    if (!config.devices.includes(parsed.data.device ?? 'cpu')) {
      fail(res, 'invalid_request');
      return;
    }
    const images = parsed.data.images ?? [];
    if (
      images.length > config.maxImages ||
      images.some((image) => {
        const encodedLength = image.length - image.indexOf(',') - 1;
        const bytes =
          (encodedLength * 3) / 4 - (Number(image.endsWith('=')) + Number(image.endsWith('==')));
        return bytes > config.maxImageBytes;
      })
    ) {
      fail(res, 'too_long');
      return;
    }

    const target = `${config.baseURL}/v1/decisions`;
    /* SSRF guard, the same contract as speech/OCR: the operator's YAML chooses the host, but a
       wrong or repointed value must not turn this authenticated route into a probe of the
       deployment's internal network. A private destination (a tailnet IP like a Mac Studio is
       one) needs an explicit `allowedAddresses` exemption. `resolveSystemOne` already resolved
       the `${ENV_VAR}` references, so the guard sees the real address. */
    let hostname: string;
    let port: string | null;
    try {
      const url = new URL(target);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        fail(res, 'disabled');
        return;
      }
      hostname = url.hostname.replace(/^\[|\]$/g, '');
      port = url.port || (url.protocol === 'https:' ? '443' : '80');
    } catch {
      fail(res, 'disabled');
      return;
    }
    const exempt = config.allowedAddresses ?? [];
    /* `resolveHostnameSSRF` exempts only a private resolved IP, so an http URL that is already
       a private literal needs the same host:port pair here as well. */
    const exempted = isAddressAllowed(hostname, exempt, port);
    if (
      !exempted &&
      (isSSRFTarget(hostname, exempt, port) || (await resolveHostnameSSRF(hostname, exempt, port)))
    ) {
      logger.warn('[SystemOne] Decision service address is blocked', { hostname });
      fail(res, 'disabled');
      return;
    }
    try {
      /** `redirect: 'error'` keeps the bearer key from following a redirect to another host. */
      const upstream = await fetch(target, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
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
