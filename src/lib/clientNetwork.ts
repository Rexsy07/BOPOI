import { fetchWithTimeout } from './supabaseResilience.ts';

const SENSITIVE_CLIENT_KEY_REGEX =
  /(token|secret|password|authorization|cookie|apikey|api_key|email|session|bearer)/i;

function scrubClientLogText(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+/g, '[REDACTED_JWT]')
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_KEY]')
    .replace(/sb_(?:secret|publishable)_[A-Za-z0-9\-_]{10,}/gi, '[REDACTED_SB_KEY]')
    .replace(/(apiKey|api_key|token|access_token|refresh_token|password|secret)=([^&\s]+)/gi, '$1=[REDACTED]')
    .replace(/([a-zA-Z0-9._%+-])[a-zA-Z0-9._%+-]*@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g, '$1***@$2')
    .slice(0, 300);
}

function scrubClientContext(context: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(context)) {
    if (SENSITIVE_CLIENT_KEY_REGEX.test(k)) {
      safe[k] = '[REDACTED]';
    } else if (typeof v === 'string') {
      safe[k] = scrubClientLogText(v);
    } else {
      safe[k] = v;
    }
  }
  return safe;
}

/**
 * Structured client-side warning logger so non-fatal fallbacks never hide errors
 * silently while redacting tokens or accidental emails.
 */
export function logClientWarn(
  scope: string,
  err: unknown,
  context?: Record<string, unknown>
): void {
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === 'object' && err !== null && 'message' in err
      ? String((err as { message?: unknown }).message)
      : String(err ?? 'Unknown error');
  const safeMsg = scrubClientLogText(rawMessage || 'Unknown error');
  if (context && Object.keys(context).length > 0) {
    console.warn(`[Bopoi:${scope}]`, safeMsg, scrubClientContext(context));
  } else {
    console.warn(`[Bopoi:${scope}]`, safeMsg);
  }
}

export function isNavigatorOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export function parseRetryAfterSeconds(
  res: Response,
  jsonBody?: Record<string, unknown> | null
): number | null {
  if (jsonBody && typeof jsonBody.retryAfterSeconds === 'number' && jsonBody.retryAfterSeconds > 0) {
    return Math.ceil(jsonBody.retryAfterSeconds);
  }
  const header = res.headers.get('retry-after');
  if (!header) return null;
  const numeric = Number(header);
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.ceil(numeric);
  }
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    const delta = Math.ceil((dateMs - Date.now()) / 1000);
    return delta > 0 ? delta : null;
  }
  return null;
}

export interface ResilientFetchResult<T = any> {
  ok: boolean;
  status: number;
  data: T | null;
  error: string | null;
  isOffline: boolean;
  isRateLimited: boolean;
  retryAfterSeconds: number | null;
  response: Response | null;
  contentType: string;
}

/**
 * Fault-tolerant wrapper around `fetchWithTimeout` for browser API calls:
 * - Short-circuits cleanly when the browser is offline
 * - Aborts hung connections after `timeoutMs`
 * - Parses `429 Retry-After` and `5xx` responses into user-friendly error copy
 */
export async function resilientFetch<T = any>(
  input: RequestInfo | URL,
  init: RequestInit = {},
  options: { timeoutMs?: number; expectJson?: boolean } = {}
): Promise<ResilientFetchResult<T>> {
  const timeoutMs = options.timeoutMs ?? 12_000;

  if (isNavigatorOffline()) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: 'You appear to be offline. Reconnect to the internet and try again.',
      isOffline: true,
      isRateLimited: false,
      retryAfterSeconds: null,
      response: null,
      contentType: '',
    };
  }

  try {
    const res = await fetchWithTimeout(input, init, timeoutMs);
    const contentType = res.headers.get('content-type') || '';
    let parsedJson: any = null;
    if (contentType.includes('application/json')) {
      try {
        parsedJson = await res.json();
      } catch (parseErr) {
        logClientWarn('resilient_fetch_json_parse', parseErr, {
          status: res.status,
          url: typeof input === 'string' ? input : 'request',
        });
      }
    }

    if (res.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(res, parsedJson);
      const waitHint = retryAfterSeconds ? ` Try again in ~${retryAfterSeconds}s.` : ' Please wait a moment and try again.';
      return {
        ok: false,
        status: 429,
        data: parsedJson,
        error:
          (typeof parsedJson?.error === 'string' && parsedJson.error) ||
          `Too many requests right now.${waitHint}`,
        isOffline: false,
        isRateLimited: true,
        retryAfterSeconds,
        response: res,
        contentType,
      };
    }

    if (!res.ok) {
      const fallbackError =
        res.status >= 500
          ? 'The server had a temporary hiccup. Please try again in a moment.'
          : `Request failed (status ${res.status}).`;
      return {
        ok: false,
        status: res.status,
        data: parsedJson,
        error:
          (typeof parsedJson?.error === 'string' && parsedJson.error) || fallbackError,
        isOffline: false,
        isRateLimited: false,
        retryAfterSeconds: null,
        response: res,
        contentType,
      };
    }

    return {
      ok: true,
      status: res.status,
      data: parsedJson,
      error: null,
      isOffline: false,
      isRateLimited: false,
      retryAfterSeconds: null,
      response: res,
      contentType,
    };
  } catch (err) {
    const isAbort =
      (err instanceof Error && (err.name === 'AbortError' || err.message.toLowerCase().includes('timed out'))) ||
      false;
    logClientWarn('resilient_fetch_network', err, {
      url: typeof input === 'string' ? input : 'request',
      isAbort,
    });

    const offlineNow = isNavigatorOffline();
    return {
      ok: false,
      status: 0,
      data: null,
      error: offlineNow
        ? 'You appear to be offline. Reconnect to the internet and try again.'
        : isAbort
        ? 'Request timed out — please check your connection and try again.'
        : 'Network connection interrupted. Please try again.',
      isOffline: offlineNow,
      isRateLimited: false,
      retryAfterSeconds: null,
      response: null,
      contentType: '',
    };
  }
}
