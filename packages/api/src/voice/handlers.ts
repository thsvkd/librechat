import multer from 'multer';
import { Router } from 'express';
import {
  voiceSpeechSchema,
  voiceTranscriptionSchema,
  voiceTranscriptSchema,
} from 'librechat-data-provider';
import type { TVoiceErrorCode } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { ResolvedVoice } from './config';
import type { ServerRequest } from '~/types';
import { isAddressAllowed, isSSRFTarget, resolveHostnameSSRF } from '~/auth';
import { resolveVoice } from './config';

const STATUS: Record<TVoiceErrorCode, number> = {
  invalid_request: 400,
  too_large: 413,
  disabled: 404,
  busy: 429,
  timeout: 504,
  unavailable: 502,
};
class VoiceFailure extends Error {
  constructor(readonly code: TVoiceErrorCode) {
    super(code);
  }
}
function fail(res: Response, code: TVoiceErrorCode): void {
  if (!res.destroyed && !res.headersSent) {
    res.status(STATUS[code]).json({ code });
  }
}
async function allowed(config: ResolvedVoice): Promise<boolean> {
  const url = new URL(config.baseURL);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const exemptions = config.allowedAddresses ?? [];
  return (
    isAddressAllowed(hostname, exemptions, port) ||
    !(
      isSSRFTarget(hostname, exemptions, port) ||
      (await resolveHostnameSSRF(hostname, exemptions, port))
    )
  );
}
async function readBounded(response: globalThis.Response, limit: number): Promise<Buffer> {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new VoiceFailure('unavailable');
  }
  const reader = response.body?.getReader();
  if (!reader) {
    throw new VoiceFailure('unavailable');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      bytes += result.value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw new VoiceFailure('unavailable');
      }
      chunks.push(Buffer.from(result.value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, bytes);
}
function upload(
  req: Request,
  res: Response,
  maxUploadBytes: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      req.unpipe();
      req.resume();
      res.once('finish', () => {
        if (!req.complete) {
          req.destroy();
        }
      });
      reject(new VoiceFailure('unavailable'));
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    multer({
      storage: multer.memoryStorage(),
      limits: { fileSize: maxUploadBytes, files: 1, fields: 2, fieldSize: 32, parts: 3 },
    }).single('file')(req, res, (error: unknown) => {
      signal.removeEventListener('abort', abort);
      if (error) {
        reject(
          new VoiceFailure(
            error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE'
              ? 'too_large'
              : 'invalid_request',
          ),
        );
      } else {
        resolve();
      }
    });
  });
}

export function createVoiceRouter({ fetch }: { fetch: typeof globalThis.fetch }): Router {
  const router = Router();
  for (const mode of ['transcriptions', 'speech'] as const) {
    router.post(`/${mode}`, async (req, res) => {
      const request = req as ServerRequest;
      if (!request.user) {
        res.status(401).json({ code: 'unauthorized' });
        return;
      }
      const resolved = resolveVoice(request.config?.voice);
      if (!resolved.ok) {
        fail(res, resolved.error.code);
        return;
      }
      const config = resolved.value;
      const controller = new AbortController();
      let timedOut = false;
      const abort = () => controller.abort();
      const close = () => {
        if (!res.writableEnded) {
          abort();
        }
      };
      req.on('aborted', abort);
      res.on('close', close);
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, config.timeoutMs);
      let upstream: globalThis.Response | undefined;
      try {
        let body: FormData | string;
        if (mode === 'transcriptions') {
          await upload(req, res, config.maxUploadBytes, controller.signal);
          const parsed = voiceTranscriptionSchema.safeParse(req.body);
          if (!parsed.success || !req.file || req.file.size === 0) {
            throw new VoiceFailure('invalid_request');
          }
          const form = new FormData();
          form.set(
            'file',
            new Blob([new Uint8Array(req.file.buffer)], { type: req.file.mimetype }),
            `audio${/\.(wav|mp3|m4a|ogg|flac|webm|mp4|aac)$/i.exec(req.file.originalname)?.[0]?.toLowerCase() ?? '.bin'}`,
          );
          form.set('model', config.models.transcription[parsed.data.device]);
          form.set('language', parsed.data.language);
          form.set('response_format', 'json');
          body = form;
        } else {
          if (typeof req.body?.input === 'string' && req.body.input.length > config.maxInputChars) {
            throw new VoiceFailure('too_large');
          }
          const parsed = voiceSpeechSchema.safeParse(req.body);
          if (!parsed.success) {
            throw new VoiceFailure('invalid_request');
          }
          const { input, language, device } = parsed.data;
          body = JSON.stringify({
            input,
            language,
            model: config.models.speech[device],
            voice: config.voice,
            response_format: 'wav',
          });
        }
        if (!(await allowed(config))) {
          throw new VoiceFailure('unavailable');
        }
        upstream = await fetch(`${config.baseURL}/v1/audio/${mode}`, {
          method: 'POST',
          redirect: 'error',
          body,
          signal: controller.signal,
          headers: {
            ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
            ...(mode === 'speech' ? { 'Content-Type': 'application/json' } : {}),
          },
        });
        if (!upstream.ok) {
          let code: TVoiceErrorCode = 'unavailable';
          if (upstream.status === 429) {
            code = 'busy';
          } else if (upstream.status === 413) {
            code = 'too_large';
          } else if (upstream.status === 400 || upstream.status === 422) {
            code = 'invalid_request';
          }
          throw new VoiceFailure(code);
        }
        const data = await readBounded(upstream, config.maxResponseBytes);
        if (controller.signal.aborted) {
          throw new VoiceFailure(timedOut ? 'timeout' : 'unavailable');
        }
        if (mode === 'speech') {
          if (
            data.length < 12 ||
            data.toString('ascii', 0, 4) !== 'RIFF' ||
            data.toString('ascii', 8, 12) !== 'WAVE'
          ) {
            throw new VoiceFailure('unavailable');
          }
          res.set({
            'Content-Type': 'audio/wav',
            'Content-Disposition': 'attachment; filename="speech.wav"',
            'Cache-Control': 'no-store',
          });
          res.send(data);
        } else {
          const parsed = voiceTranscriptSchema.safeParse(JSON.parse(data.toString()));
          if (!parsed.success) {
            throw new VoiceFailure('unavailable');
          }
          res.set('Cache-Control', 'no-store').json(parsed.data);
        }
      } catch (error) {
        let code: TVoiceErrorCode = 'unavailable';
        if (timedOut) {
          code = 'timeout';
        } else if (error instanceof VoiceFailure) {
          code = error.code;
        }
        fail(res, code);
      } finally {
        clearTimeout(timeout);
        req.off('aborted', abort);
        res.off('close', close);
        controller.abort();
        await upstream?.body?.cancel().catch(() => undefined);
        if (req.file) {
          req.file.buffer = Buffer.alloc(0);
        }
      }
    });
  }
  return router;
}
