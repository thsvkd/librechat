import { extractEnvVariable, systemOneConfigSchema } from 'librechat-data-provider';
import type { TSystemOneConfig } from 'librechat-data-provider';

/** What a `${NAME}` reference still looks like when the environment had nothing to fill it. */
const UNRESOLVED = /\$\{[^}]*\}/;

export type ResolvedSystemOne = Required<Pick<TSystemOneConfig, 'baseURL'>> &
  Omit<TSystemOneConfig, 'baseURL'>;

export type SystemOneResolution =
  | { ok: true; value: ResolvedSystemOne }
  | { ok: false; error: { code: 'disabled' | 'bad_address' | 'bad_key' } };

/**
 * The System 1 settings with their `${ENV_VAR}` references resolved, or why there is nothing to
 * call. `disabled` means the operator has not turned it on; the other two mean it is on but the
 * environment leaves the address not a URL or the key an unfilled reference.
 */
export function resolveSystemOne(raw: unknown): SystemOneResolution {
  const loaded = systemOneConfigSchema.safeParse(raw ?? {});
  if (!loaded.success || loaded.data.enabled !== true || !loaded.data.baseURL) {
    return { ok: false, error: { code: 'disabled' } };
  }

  const baseURL = extractEnvVariable(loaded.data.baseURL).replace(/\/+$/, '');
  if (!URL.canParse(baseURL)) {
    return { ok: false, error: { code: 'bad_address' } };
  }

  const apiKey = loaded.data.apiKey ? extractEnvVariable(loaded.data.apiKey) : undefined;
  if (apiKey != null && UNRESOLVED.test(apiKey)) {
    return { ok: false, error: { code: 'bad_key' } };
  }
  return { ok: true, value: { ...loaded.data, baseURL, apiKey } };
}

/** Public startup metadata; service addresses and credentials never leave the server. */
export function getSystemOneCapability(raw: unknown): {
  systemOneEnabled: boolean;
  systemOneDevices: Array<'cpu' | 'gpu'>;
  systemOneImageLimits: { maxImages: number; maxImageBytes: number };
} {
  const parsed = systemOneConfigSchema.safeParse(raw ?? {});
  const config = parsed.success ? parsed.data : systemOneConfigSchema.parse({});
  return {
    systemOneEnabled: resolveSystemOne(raw).ok,
    systemOneDevices: config.devices,
    systemOneImageLimits: { maxImages: config.maxImages, maxImageBytes: config.maxImageBytes },
  };
}
