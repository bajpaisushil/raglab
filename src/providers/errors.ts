import { excerpt } from '@/core/util/text';

export type ProviderErrorKind = 'quota' | 'auth' | 'rate_limit' | 'timeout' | 'network' | 'provider';

export interface ProviderErrorInfo {
  kind: ProviderErrorKind;
  title: string;
  message: string;
  detail: string;
  providerId?: string;
  suggestLocalInstall: boolean;
}

const QUOTA_PATTERNS = [
  /insufficient[_\s-]?quota/i,
  /resource[_\s-]?exhausted/i,
  /exceeded\s+(?:your\s+)?(?:current\s+)?quota/i,
  /quota\s+(?:exceeded|exhausted|reached|limit|full)/i,
  /credit\s+balance\s+is\s+too\s+low/i,
  /out\s+of\s+credits?/i,
  /credits?\s+(?:exhausted|depleted|used\s+up)/i,
  /check\s+your\s+plan\s+and\s+billing/i,
  /billing\s+(?:hard\s+)?limit/i,
  /usage\s+limit\s+(?:reached|exceeded)/i,
  /spending\s+limit/i,
  /hard\s+limit\s+has\s+been\s+reached/i,
  /limit:\s*0\b/i,
  /free[_\s-]?tier.*(?:limit|quota|exhausted)/i,
  /(?:daily|monthly)\s+(?:limit|quota)/i,
  /api\s*key\s+(?:is\s+)?(?:full|exhausted|depleted)/i,
  /can(?:'t|not)\s+be\s+used\s+further/i,
];

const AUTH_PATTERNS = [
  /invalid\s+api\s*key/i,
  /api\s*key\s+(?:not\s+valid|invalid|expired|revoked|disabled)/i,
  /incorrect\s+api\s*key/i,
  /authentication\s+(?:failed|error)/i,
  /unauthorized/i,
  /permission[_\s-]?denied/i,
  /invalid\s+x-api-key/i,
  /api_key_invalid/i,
];

const RATE_LIMIT_PATTERNS = [
  /rate[_\s-]?limit/i,
  /too\s+many\s+requests/i,
  /requests?\s+per\s+(?:minute|second|day)/i,
  /\bHTTP\s*429\b/i,
];

const TIMEOUT_PATTERNS = [
  /timed?\s*out/i,
  /timeout/i,
  /TimeoutError/i,
  /deadline[_\s-]?exceeded/i,
];

const NETWORK_PATTERNS = [
  /failed\s+to\s+fetch/i,
  /network\s*error/i,
  /fetch\s+failed/i,
  /ECONNREFUSED/i,
  /ENOTFOUND/i,
  /offline/i,
];

/**
 * True when an upstream error body or status means the key's quota, billing or
 * credit balance is exhausted — retrying will never succeed and only wastes time.
 */
export function isQuotaExhaustedError(text: string, status?: number): boolean {
  if (status === 402) return true;
  if (QUOTA_PATTERNS.some((re) => re.test(text))) return true;
  return false;
}

export function isAuthError(text: string, status?: number): boolean {
  if (status === 401) return true;
  if (AUTH_PATTERNS.some((re) => re.test(text))) return true;
  if (status === 403 && !isQuotaExhaustedError(text, status)) return true;
  return false;
}

function extractHttpStatus(text: string): number | undefined {
  const match = /\bHTTP\s*(\d{3})\b/i.exec(text);
  return match ? Number.parseInt(match[1], 10) : undefined;
}

export function isLocalOrDemoProvider(providerId?: string): boolean {
  if (!providerId) return false;
  return providerId.startsWith('local-') || providerId.startsWith('demo-');
}

/**
 * Turns a raw provider error into a structured, user-facing explanation with a
 * clear recommendation to install/use the on-device local model when a hosted
 * API key cannot be used.
 */
export function classifyProviderError(error: unknown, providerId?: string): ProviderErrorInfo {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'The provider request failed.';
  const detail = excerpt(raw.trim() || 'Unknown provider error.', 260);
  const status = extractHttpStatus(detail);
  const local = isLocalOrDemoProvider(providerId);

  if (isQuotaExhaustedError(detail, status)) {
    return {
      kind: 'quota',
      title: 'API key quota exhausted',
      message:
        'Your hosted API key has reached its usage or credit limit and cannot be used further. Install the local on-device model to keep answering without an API key, switch to a different key, or use the instant extractive baseline.',
      detail,
      providerId,
      suggestLocalInstall: !local,
    };
  }

  if (isAuthError(detail, status)) {
    return {
      kind: 'auth',
      title: 'API key rejected',
      message:
        'The hosted provider rejected this API key. Update or replace the key in Providers, or install the local on-device model to run without an API key.',
      detail,
      providerId,
      suggestLocalInstall: !local,
    };
  }

  if (status === 429 || RATE_LIMIT_PATTERNS.some((re) => re.test(detail))) {
    return {
      kind: 'rate_limit',
      title: 'API rate limit reached',
      message:
        'The hosted API key is currently rate-limited or out of quota and cannot serve this request right now. You can wait and retry, or install the local on-device model to run with no API limits.',
      detail,
      providerId,
      suggestLocalInstall: !local,
    };
  }

  if (TIMEOUT_PATTERNS.some((re) => re.test(detail))) {
    return {
      kind: 'timeout',
      title: 'Answer request timed out',
      message: local
        ? 'The on-device model took too long to respond. Try a shorter context or switch to the instant extractive baseline.'
        : 'The hosted model did not respond in time. Try again, or install the local on-device model to run directly in your browser.',
      detail,
      providerId,
      suggestLocalInstall: !local,
    };
  }

  if (NETWORK_PATTERNS.some((re) => re.test(detail))) {
    return {
      kind: 'network',
      title: 'Could not reach the answer model',
      message:
        'The network request to the hosted provider failed. Check your connection, or install the local on-device model to answer offline.',
      detail,
      providerId,
      suggestLocalInstall: !local,
    };
  }

  return {
    kind: 'provider',
    title: local ? 'On-device model failed' : 'Hosted answer model failed',
    message: local
      ? 'The on-device model encountered an error while generating an answer.'
      : 'The hosted model returned an error and could not answer this question. You can install the local on-device model to run without an external API.',
    detail,
    providerId,
    suggestLocalInstall: !local,
  };
}
