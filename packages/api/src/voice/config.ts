import { extractEnvVariable, voiceConfigSchema } from 'librechat-data-provider';
import type { TVoiceConfig, TStartupConfig } from 'librechat-data-provider';

export type ResolvedVoice = TVoiceConfig & { baseURL: string };
export type VoiceResolution =
  | { ok: true; value: ResolvedVoice }
  | { ok: false; error: { code: 'disabled' | 'unavailable' } };
export function resolveVoice(raw: unknown): VoiceResolution {
  const parsed = voiceConfigSchema.safeParse(raw ?? {});
  if (!parsed.success || !parsed.data.enabled) {
    return { ok: false, error: { code: 'disabled' } };
  }
  const config = parsed.data;
  const baseURL = extractEnvVariable(config.baseURL ?? '').replace(/\/+$/, '');
  const apiKey = config.apiKey ? extractEnvVariable(config.apiKey) : undefined;
  try {
    const url = new URL(baseURL);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      /\$\{/.test(baseURL) ||
      (apiKey != null && /\$\{/.test(apiKey))
    ) {
      return { ok: false, error: { code: 'unavailable' } };
    }
  } catch {
    return { ok: false, error: { code: 'unavailable' } };
  }
  return { ok: true, value: { ...config, baseURL, apiKey } };
}

export function getVoiceCapability(raw: unknown): NonNullable<TStartupConfig['voice']> {
  const resolved = resolveVoice(raw);
  if (!resolved.ok) {
    return { enabled: false };
  }
  const { maxUploadBytes, maxInputChars, timeoutMs } = resolved.value;
  return { enabled: true, maxUploadBytes, maxInputChars, timeoutMs };
}
