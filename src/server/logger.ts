const REDACT_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  /Basic\s+[A-Za-z0-9+/=]{8,}/gi,
  /AIza[0-9A-Za-z\-_]{20,}/g,
  /sb_(?:secret|publishable)_[A-Za-z0-9\-_]{10,}/gi,
  /sbp_[A-Za-z0-9\-_]{16,}/g,
  /eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+/g,
  /https?:\/\/[^:\s/@]+:[^@\s/]+@/gi,
  /([a-zA-Z0-9._%+-])[a-zA-Z0-9._%+-]*@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g,
  /(apiKey|api_key|token|access_token|refresh_token|secret|password|authorization|cookie|set-cookie|service_role|anon_key|x-bopoi-webhook-secret)\s*[:=]\s*([^\s&,;]+)/gi,
];

const SENSITIVE_META_KEY_REGEX =
  /(token|secret|password|authorization|cookie|apikey|api_key|service_role|email|bearer|credential|session)/i;

export function redactSensitiveText(raw: string): string {
  let out = raw;
  out = out.replace(REDACT_PATTERNS[0], 'Bearer [REDACTED]');
  out = out.replace(REDACT_PATTERNS[1], 'Basic [REDACTED]');
  out = out.replace(REDACT_PATTERNS[2], '[REDACTED_GEMINI_KEY]');
  out = out.replace(REDACT_PATTERNS[3], '[REDACTED_SB_KEY]');
  out = out.replace(REDACT_PATTERNS[4], '[REDACTED_SB_TOKEN]');
  out = out.replace(REDACT_PATTERNS[5], '[REDACTED_JWT]');
  out = out.replace(REDACT_PATTERNS[6], 'https://[REDACTED]@');
  out = out.replace(REDACT_PATTERNS[7], '$1***@$2');
  out = out.replace(REDACT_PATTERNS[8], (_m, key) => `${key}=[REDACTED]`);
  return out;
}

function sanitizeMetaValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveText(value).slice(0, 500);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 25).map((item) => sanitizeMetaValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 30)) {
      if (SENSITIVE_META_KEY_REGEX.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeMetaValue(v, depth + 1);
      }
    }
    return out;
  }
  return redactSensitiveText(String(value)).slice(0, 200);
}

function sanitizeMetaRecord(meta?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  return sanitizeMetaValue(meta, 0) as Record<string, unknown>;
}

export function extractErrorSummary(err: unknown): {
  name: string;
  message: string;
  status?: number;
  code?: string;
} {
  if (err instanceof Error) {
    const anyErr = err as Error & { status?: unknown; code?: unknown };
    return {
      name: err.name || 'Error',
      message: redactSensitiveText(err.message || 'Unknown error').slice(0, 400),
      ...(typeof anyErr.status === 'number' ? { status: anyErr.status } : {}),
      ...(typeof anyErr.code === 'string' ? { code: anyErr.code } : {}),
    };
  }
  return {
    name: 'UnknownError',
    message: redactSensitiveText(String(err ?? 'Unknown error')).slice(0, 400),
  };
}

export function logServerInfo(scope: string, message: string, meta?: Record<string, unknown>): void {
  const safeMeta = sanitizeMetaRecord(meta);
  console.info(
    JSON.stringify({
      level: 'info',
      ts: new Date().toISOString(),
      scope,
      message: redactSensitiveText(message),
      ...(safeMeta ? { meta: safeMeta } : {}),
    })
  );
}

export function logServerWarn(
  scope: string,
  message: string,
  err?: unknown,
  meta?: Record<string, unknown>
): void {
  const safeMeta = sanitizeMetaRecord(meta);
  console.warn(
    JSON.stringify({
      level: 'warn',
      ts: new Date().toISOString(),
      scope,
      message: redactSensitiveText(message),
      ...(err !== undefined ? { error: extractErrorSummary(err) } : {}),
      ...(safeMeta ? { meta: safeMeta } : {}),
    })
  );
}

export function logServerError(
  scope: string,
  message: string,
  err?: unknown,
  meta?: Record<string, unknown>
): void {
  const safeMeta = sanitizeMetaRecord(meta);
  console.error(
    JSON.stringify({
      level: 'error',
      ts: new Date().toISOString(),
      scope,
      message: redactSensitiveText(message),
      ...(err !== undefined ? { error: extractErrorSummary(err) } : {}),
      ...(safeMeta ? { meta: safeMeta } : {}),
    })
  );
}

export class OperationTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = 'OperationTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Executes an async operation bound to an AbortController timeout so upstream calls
 * terminate cleanly before Vercel kills the serverless invocation.
 */
export async function withAbortTimeout<T>(
  timeoutMs: number,
  label: string,
  fn: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(new OperationTimeoutError(label, timeoutMs));
      reject(new OperationTimeoutError(label, timeoutMs));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });

  try {
    return await Promise.race([fn(controller.signal), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 8000,
  label = 'Upstream fetch'
): Promise<Response> {
  return withAbortTimeout(timeoutMs, label, (signal) =>
    fetch(url, {
      ...init,
      signal: init.signal ?? signal,
    })
  );
}
