import type { PostgrestError } from '@supabase/supabase-js';

export const PUBLIC_PROFILE_CORE_COLUMNS =
  'id, username, display_name, avatar_url, bio, link_active, followers_count, following_count, campus, custom_prompt, is_creator, created_at';

export const PUBLIC_PROFILE_EXTENDED_COLUMNS =
  'id, username, display_name, avatar_url, bio, link_active, followers_count, following_count, campus, custom_prompt, role, is_admin, is_verified, is_creator, is_suspended, suspension_reason, onboarding_completed, created_at';

export const SELF_PROFILE_COLUMNS =
  'id, username, display_name, email, avatar_url, bio, link_active, followers_count, following_count, campus, custom_prompt, role, is_admin, is_verified, is_creator, is_suspended, suspension_reason, onboarding_completed, created_at';

export const SELF_PROFILE_CORE_COLUMNS =
  'id, username, display_name, email, avatar_url, bio, link_active, followers_count, following_count, campus, custom_prompt, is_creator, created_at';

export const SOCIAL_POST_CORE_COLUMNS =
  'id, type, author_user_id, author_name, author_username, author_avatar, author_campus, is_anonymous, category, title, content, hashtags, likes_count, comments_count, shares_count, poll_total_votes, poll_expires_in, poll_expires_at, created_at, updated_at';

export const SOCIAL_POST_EXTENDED_COLUMNS =
  'id, type, author_user_id, author_name, author_username, author_avatar, author_campus, author_is_verified, is_anonymous, category, title, content, hashtags, likes_count, comments_count, shares_count, poll_total_votes, poll_expires_in, poll_expires_at, is_pinned, is_featured, created_at, updated_at';

export const POLL_OPTION_COLUMNS = 'id, post_id, text, votes, sort_order, created_at';

export const POST_COMMENT_COLUMNS =
  'id, post_id, parent_id, author_user_id, author_name, author_username, author_avatar, author_campus, is_anonymous, reply_to_author, reply_to_username, text, likes_count, created_at';

export const COMMUNITY_ROOM_CORE_COLUMNS =
  'id, name, description, category, members_count, online_count, icon_emoji, icon_bg, creator_user_id, creator_name, creator_alias, is_custom_room, is_anonymous_only, tags, created_at, updated_at';

export const COMMUNITY_ROOM_EXTENDED_COLUMNS =
  'id, name, description, category, members_count, online_count, icon_emoji, icon_bg, creator_user_id, creator_name, creator_alias, is_custom_room, is_anonymous_only, is_locked, is_featured, tags, created_at, updated_at';

export const ROOM_MESSAGE_COLUMNS =
  'id, room_id, author_user_id, author_name, author_username, author_avatar, author_campus, author_mask_emoji, author_alias, is_anonymous, text, reply_to_id, reply_to_author_name, reply_to_text, likes_count, reactions, created_at';

export const ROOM_PERSONA_COLUMNS =
  'room_id, user_id, alias, mask_id, mask_emoji, is_custom, assigned_at';

export const MESSAGE_ANSWER_COLUMNS =
  'id, message_id, author_user_id, author_username, author_display_name, question_text, answer_text, is_public, is_draft, likes_count, created_at, updated_at';

export const NOTIFICATION_COLUMNS =
  'id, recipient_user_id, actor_user_id, actor_name, actor_username, actor_avatar, is_anonymous, type, title, body, target_view, target_id, is_read, read_at, created_at';

export const USER_SAFETY_COLUMNS =
  'user_id, hidden_words, blocked_senders, allow_public_sharing, updated_at';

export const MODERATION_REPORT_EXTENDED_COLUMNS =
  'id, reporter_user_id, reporter_username, target_type, target_id, reason, status, admin_notes, resolved_by, resolved_at, created_at';

export const MODERATION_REPORT_CORE_COLUMNS =
  'id, reporter_user_id, target_type, target_id, reason, status, created_at';

export const CAMPUS_ANNOUNCEMENT_COLUMNS =
  'id, title, body, campus, badge_label, severity, action_view, is_active, created_by, created_by_username, created_at';

export const ADMIN_AUDIT_LOG_COLUMNS =
  'id, admin_user_id, admin_username, action_type, target_type, target_id, summary, created_at';

export const PLATFORM_SETTINGS_COLUMNS =
  'id, global_blocked_words, allow_anonymous_confessions, allow_new_rooms, maintenance_mode, updated_by, updated_at';

export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = 10_000
): Promise<Response> {
  const controller = new AbortController();
  const externalSignal = init.signal;
  let onExternalAbort: (() => void) | null = null;

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      onExternalAbort = () => controller.abort(externalSignal.reason);
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

const TRANSIENT_PG_CODES = new Set([
  '57014', // query_canceled / statement_timeout
  '53300', // too_many_connections
  '53400', // configuration_limit_exceeded
  '08000', // connection_exception
  '08003', // connection_does_not_exist
  '08006', // connection_failure
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  'PGRST000', // PostgREST could not connect to db
  'PGRST001', // PostgREST internal connection error
]);

const CIRCUIT_BREAKER_THRESHOLD = 4;
const CIRCUIT_OPEN_MS = 15_000;

interface CircuitState {
  consecutiveFailures: number;
  openUntil: number;
}

const circuitRegistry = new Map<string, CircuitState>();

export function isCircuitOpen(key: string): boolean {
  const state = circuitRegistry.get(key);
  if (!state) return false;
  if (state.openUntil <= 0) return false;
  if (Date.now() < state.openUntil) return true;
  circuitRegistry.delete(key);
  return false;
}

export function recordCircuitSuccess(key: string): void {
  circuitRegistry.delete(key);
}

export function recordCircuitFailure(key: string): void {
  const now = Date.now();
  const prev = circuitRegistry.get(key);
  const failures = (prev ? prev.consecutiveFailures : 0) + 1;
  circuitRegistry.set(key, {
    consecutiveFailures: failures,
    openUntil: failures >= CIRCUIT_BREAKER_THRESHOLD ? now + CIRCUIT_OPEN_MS : 0,
  });
}

/**
 * Wraps browser fetch passed into `createClient(..., { global: { fetch } })` with an
 * AbortController timeout so slow/stalled Supabase REST, Auth, or Storage calls never hang.
 */
export function createTimeoutSupabaseFetch(defaultTimeoutMs = 12_000): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const isStorageUpload = urlStr.includes('/storage/v1/object');
    const timeoutMs = isStorageUpload ? Math.max(defaultTimeoutMs, 35_000) : defaultTimeoutMs;

    const controller = new AbortController();
    const externalSignal = init?.signal;
    let onExternalAbort: (() => void) | null = null;

    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        onExternalAbort = () => controller.abort(externalSignal.reason);
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      controller.abort(new Error(`Supabase request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    try {
      return await fetch(input, {
        ...init,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  };
}

export function isMissingColumnError(err?: Partial<PostgrestError> | null): boolean {
  if (!err) return false;
  return (
    err.code === '42703' ||
    err.code === 'PGRST204' ||
    String(err.message || '').toLowerCase().includes('does not exist')
  );
}

export function isTransientSupabaseError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as { code?: string; status?: number; statusCode?: number; message?: string; name?: string };
  if (anyErr.code && TRANSIENT_PG_CODES.has(String(anyErr.code))) return true;
  const status = Number(anyErr.status ?? anyErr.statusCode ?? 0);
  if (status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const msg = String(anyErr.message || '').toLowerCase();
  if (
    anyErr.name === 'AbortError' ||
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('load failed') ||
    msg.includes('econnreset') ||
    msg.includes('too many connections')
  ) {
    return true;
  }
  return false;
}

function scrubSupabaseLogText(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+/g, '[REDACTED_JWT]')
    .replace(/([a-zA-Z0-9._%+-])[a-zA-Z0-9._%+-]*@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g, '$1***@$2')
    .slice(0, 300);
}

export function logSupabaseWarn(operation: string, err: unknown, context?: Record<string, unknown>): void {
  const rawSummary =
    err instanceof Error
      ? err.message
      : typeof err === 'object' && err !== null && 'message' in err
      ? String((err as { message?: unknown }).message)
      : String(err);
  const summary = scrubSupabaseLogText(rawSummary || 'Unknown error');
  if (context && Object.keys(context).length > 0) {
    const safeCtx: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(context)) {
      if (/(token|secret|password|authorization|cookie|email|session)/i.test(k)) {
        safeCtx[k] = '[REDACTED]';
      } else {
        safeCtx[k] = typeof v === 'string' ? scrubSupabaseLogText(v) : v;
      }
    }
    console.warn(`[Supabase:${operation}]`, summary, safeCtx);
  } else {
    console.warn(`[Supabase:${operation}]`, summary);
  }
}

/**
 * Executes a Supabase read operation with transient exponential backoff + jitter and a
 * per-operation circuit breaker so Supabase outages degrade gracefully instead of crashing the UI.
 */
export async function runSupabaseRead<T>(
  operation: string,
  fn: () => Promise<{ data: T | null; error: PostgrestError | Error | null }>,
  options?: { maxRetries?: number }
): Promise<{ data: T | null; error: PostgrestError | Error | null }> {
  if (isCircuitOpen(operation)) {
    return {
      data: null,
      error: new Error(`Circuit breaker open for ${operation}; using cached fallback`),
    };
  }

  const maxRetries = options?.maxRetries ?? 2;
  let lastError: PostgrestError | Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fn();
      if (!res.error) {
        recordCircuitSuccess(operation);
        return res;
      }

      lastError = res.error;
      if (!isTransientSupabaseError(res.error) || attempt === maxRetries) {
        if (isTransientSupabaseError(res.error)) {
          recordCircuitFailure(operation);
        }
        logSupabaseWarn(operation, res.error, { attempt: attempt + 1 });
        return { data: null, error: res.error };
      }
    } catch (caught) {
      lastError = caught instanceof Error ? caught : new Error(String(caught));
      if (!isTransientSupabaseError(caught) || attempt === maxRetries) {
        recordCircuitFailure(operation);
        logSupabaseWarn(operation, caught, { attempt: attempt + 1 });
        return { data: null, error: lastError };
      }
    }

    const backoffMs = Math.min(2500, 300 * Math.pow(2, attempt)) + Math.floor(Math.random() * 200);
    await new Promise((resolve) => setTimeout(resolve, backoffMs));
  }

  recordCircuitFailure(operation);
  return { data: null, error: lastError };
}

/**
 * Observes fire-and-forget Supabase mutations so PostgREST/network errors are always logged
 * instead of silently disappearing or triggering unhandled promise rejections.
 */
export function trackSupabaseMutation(
  operation: string,
  promiseLike: PromiseLike<{ error?: unknown } | unknown>
): void {
  Promise.resolve(promiseLike).then(
    (res) => {
      if (res && typeof res === 'object' && 'error' in res && (res as { error?: unknown }).error) {
        logSupabaseWarn(operation, (res as { error?: unknown }).error);
      }
    },
    (err) => {
      logSupabaseWarn(operation, err);
    }
  );
}

