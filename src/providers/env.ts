/**
 * Server-side provider configuration.
 *
 * The raw credential values live in `ProviderEnv` because the provider
 * constructors genuinely need them, but this module never serializes, logs or
 * returns an env object to anything client-facing: the browser only ever sees
 * `ProviderDescriptor.available` booleans derived from it. Keep it that way —
 * `hasKey()` exists so calling code can branch on presence without ever
 * touching a value.
 */
export interface ProviderEnv {
  openaiApiKey?: string;
  anthropicApiKey?: string;
  googleApiKey?: string;
  pineconeApiKey?: string;
  pineconeIndex?: string;
  /** True when this deployment refuses to call any external provider. */
  forceLocal?: boolean;
}

/** Every configurable credential/setting name, excluding the `forceLocal` flag. */
export type ProviderEnvKey = Exclude<keyof ProviderEnv, 'forceLocal'>;

export const PROVIDER_ENV_KEYS: readonly ProviderEnvKey[] = [
  'openaiApiKey',
  'anthropicApiKey',
  'googleApiKey',
  'pineconeApiKey',
  'pineconeIndex',
] as const;

/** The zero-configuration environment: demo/local providers only. */
export const EMPTY_ENV: ProviderEnv = Object.freeze({ forceLocal: false });

const ENV_VAR_NAMES: Record<ProviderEnvKey, string> = {
  openaiApiKey: 'OPENAI_API_KEY',
  anthropicApiKey: 'ANTHROPIC_API_KEY',
  googleApiKey: 'GOOGLE_API_KEY',
  pineconeApiKey: 'PINECONE_API_KEY',
  pineconeIndex: 'PINECONE_INDEX',
};

/** The env var a user must set to enable a given provider, for UI hints. */
export function envVarNameFor(key: ProviderEnvKey): string {
  return ENV_VAR_NAMES[key];
}

/**
 * Reads one variable. Guarded because this file is imported from modules that
 * are also bundled for the browser, where `process` may not exist at all.
 * A variable that is present but blank (`OPENAI_API_KEY=` in `.env.example`)
 * counts as absent — otherwise every fresh checkout would advertise providers
 * it cannot actually call.
 */
function readVar(name: string): string | undefined {
  if (typeof process === 'undefined') return undefined;
  const raw = process.env?.[name];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

/** Server-only. Returns `EMPTY_ENV`-equivalent data when nothing is configured. */
export function readServerEnv(): ProviderEnv {
  const forceLocal = TRUTHY.has((readVar('RAGLAB_FORCE_LOCAL') ?? '').toLowerCase());
  // Local-only mode strips the credentials instead of merely flagging them, so
  // no downstream code can reach an external provider by reading the field
  // directly and skipping the availability check.
  if (forceLocal) return { forceLocal: true };

  return {
    openaiApiKey: readVar(ENV_VAR_NAMES.openaiApiKey),
    anthropicApiKey: readVar(ENV_VAR_NAMES.anthropicApiKey),
    googleApiKey: readVar(ENV_VAR_NAMES.googleApiKey),
    pineconeApiKey: readVar(ENV_VAR_NAMES.pineconeApiKey),
    pineconeIndex: readVar(ENV_VAR_NAMES.pineconeIndex),
    forceLocal: false,
  };
}

/**
 * Presence check only — never returns or compares the value itself.
 * Always false under `forceLocal`, so a hand-built env that carries both a key
 * and the flag still behaves as "no credentials".
 */
export function hasKey(env: ProviderEnv | undefined, name: ProviderEnvKey): boolean {
  if (!env || env.forceLocal) return false;
  const value = env[name];
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * The subset of keys that are actually credentials. `pineconeIndex` is an index
 * name, not a secret, and on its own it cannot reach anything.
 */
const CREDENTIAL_KEYS: readonly ProviderEnvKey[] = [
  'openaiApiKey',
  'anthropicApiKey',
  'googleApiKey',
  'pineconeApiKey',
];

/**
 * True when at least one external credential is configured — i.e. when some
 * provider *could* send data off the device. False means this deployment is
 * local-only, which is also what `forceLocal` forces.
 */
export function hasAnyExternalKey(env: ProviderEnv | undefined): boolean {
  return CREDENTIAL_KEYS.some((key) => hasKey(env, key));
}
