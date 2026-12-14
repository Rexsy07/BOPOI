import { logClientWarn } from '../lib/clientNetwork.ts';

const EXPENDABLE_CACHE_KEYS = [
  'bopoi_social_posts',
  'bopoi_rooms',
  'bopoi_creators',
  'bopoi_admin_audit_logs',
  'bopoi_recent_searches',
  'bopoi_selected_post',
  'bopoi_selected_public_user',
  'bopoi_selected_message',
  'bopoi_selected_answer',
  'bopoi_asking_recipient',
  'bopoi_room_last_seen_v1',
];

export const ALL_BOPOI_CACHE_KEYS = [
  'bopoi_active_view',
  'bopoi_selected_post',
  'bopoi_selected_room',
  'bopoi_selected_message',
  'bopoi_selected_answer',
  'bopoi_selected_public_user',
  'bopoi_asking_recipient',
  'bopoi_social_posts',
  'bopoi_rooms',
  'bopoi_messages',
  'bopoi_answers',
  'bopoi_safety',
  'bopoi_creators',
  'bopoi_accounts',
  'bopoi_follow_edges',
  'bopoi_moderation_reports',
  'bopoi_campus_announcements',
  'bopoi_admin_audit_logs',
  'bopoi_platform_settings',
  'bopoi_read_convo_comments',
  'bopoi_sent_message_ids',
  'bopoi_support_tickets',
  'bopoi_reported_posts',
  'bopoi_recent_searches',
  'bopoi_room_last_seen_v1',
  'bopoi_character_backend_store',
  'bopoi_user',
  'bopoi_authenticated',
];

export function safeReadString(key: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return localStorage.getItem(key);
  } catch (err) {
    logClientWarn('storage_read_string', err, { key });
    return null;
  }
}

export function safeRemoveItem(key: string): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(key);
  } catch (err) {
    logClientWarn('storage_remove_item', err, { key });
  }
}

export function safeReadJson<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : (parsed as T);
  } catch (err) {
    logClientWarn('storage_read_json', err, { key });
    safeRemoveItem(key);
    return fallback;
  }
}

export function safeReadJsonArray<T>(key: string, fallback: T[] = []): T[] {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as T[];
    safeRemoveItem(key);
    return fallback;
  } catch (err) {
    logClientWarn('storage_read_json_array', err, { key });
    safeRemoveItem(key);
    return fallback;
  }
}

export function safeReadJsonObject<T extends Record<string, any>>(
  key: string,
  fallback: T
): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...fallback, ...parsed };
    }
    safeRemoveItem(key);
    return fallback;
  } catch (err) {
    logClientWarn('storage_read_json_object', err, { key });
    safeRemoveItem(key);
    return fallback;
  }
}

export function clearBopoiCacheStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    ALL_BOPOI_CACHE_KEYS.forEach((key) => {
      try {
        localStorage.removeItem(key);
      } catch (err) {
        logClientWarn('storage_clear_cache_key', err, { key });
      }
    });
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (
        key &&
        (key.startsWith('bopoi_room_persona_') ||
          key.startsWith('bopoi_chunk_reload'))
      ) {
        try {
          localStorage.removeItem(key);
        } catch (err) {
          logClientWarn('storage_clear_dynamic_key', err, { key });
        }
      }
    }
    try {
      sessionStorage.removeItem('bopoi_nav_history');
      sessionStorage.removeItem('bopoi_chunk_reload_at');
    } catch (err) {
      logClientWarn('storage_clear_session_keys', err);
    }
  } catch (err) {
    logClientWarn('storage_clear_cache', err);
  }
}

export function safeWriteString(key: string, value: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (firstErr) {
    logClientWarn('storage_write_string_retry', firstErr, { key });
    for (const expendable of EXPENDABLE_CACHE_KEYS) {
      if (expendable !== key) {
        safeRemoveItem(expendable);
      }
    }
    try {
      localStorage.setItem(key, value);
      return true;
    } catch (retryErr) {
      logClientWarn('storage_write_string_failed', retryErr, { key });
      return false;
    }
  }
}

export function safeWriteJson(
  key: string,
  value: unknown,
  options?: { trimArrayMax?: number }
): boolean {
  if (typeof window === 'undefined') return false;
  const payload =
    options?.trimArrayMax && Array.isArray(value)
      ? value.slice(0, options.trimArrayMax)
      : value;

  let serialized = '';
  try {
    serialized = JSON.stringify(payload);
  } catch (err) {
    logClientWarn('storage_serialize_json', err, { key });
    return false;
  }

  try {
    localStorage.setItem(key, serialized);
    return true;
  } catch (firstErr) {
    logClientWarn('storage_write_json_retry', firstErr, { key });
    // QuotaExceededError or private-mode restriction: evict heavy expendable caches and retry
    for (const expendable of EXPENDABLE_CACHE_KEYS) {
      if (expendable !== key) {
        safeRemoveItem(expendable);
      }
    }
    try {
      const compactPayload =
        Array.isArray(payload) && payload.length > 20
          ? payload.slice(0, 20)
          : payload;
      localStorage.setItem(key, JSON.stringify(compactPayload));
      return true;
    } catch (retryErr) {
      logClientWarn('storage_write_json_failed', retryErr, { key });
      return false;
    }
  }
}
