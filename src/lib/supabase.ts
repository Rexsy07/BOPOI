import { createClient, SupabaseClient, RealtimeChannel } from '@supabase/supabase-js';
import {
  SocialPost,
  CommunityRoom,
  AnonymousMessage,
  MessageAnswer,
  CreatorProfile,
  UserProfile,
  AppNotification,
  RoomMessage,
  RoomAssignedPersona,
  SocialComment,
  ActiveAppView,
  ModerationReport,
  CampusAnnouncement,
  AdminAuditLog,
  PlatformSettings,
} from '../types/index.ts';
import {
  parseReportCaseEnvelope,
  mergeModerationReports,
} from './reportChat.ts';
import {
  sanitizeSafeMediaUrl,
  stripSensitiveUserOverrideFields,
} from '../utils/urlSanitizer.ts';
import {
  fetchPersonalizedSocialFeed,
  fetchTwoTowerVectorSignals,
  TwoTowerPostSignal,
  DynamicTrendingTopic,
  fetchPeopleYouMayKnow,
  executeActivationPipeline,
  rankSocialPostsWithBandit,
  recordPostBanditInteraction,
  triggerPostVectorGeneration,
  invalidateGraphCacheForUser,
  computeLocalAdamicAdarRecommendations,
  computePostTrendingVelocityScore,
  scoreBM25FieldMatch,
  searchAndRankPosts,
  searchAndRankPeople,
  searchAndRankRooms,
  computeRoomVelocityAndAffinityScore,
  computeRelatedSocialPosts,
  rankCommentsByWilsonScore,
  computeDynamicTrendingTopics,
  DISCOVER_TOPIC_TAXONOMY,
  resolveDiscoverTopicDefinition,
  inferCanonicalPostCategory,
  scorePostTopicRelevance,
  scoreRoomTopicRelevance,
} from './retentionEngine.ts';
import type { DiscoverTopicDefinition } from './retentionEngine.ts';

export {
  fetchPersonalizedSocialFeed,
  fetchTwoTowerVectorSignals,
  fetchPeopleYouMayKnow,
  executeActivationPipeline,
  rankSocialPostsWithBandit,
  recordPostBanditInteraction,
  triggerPostVectorGeneration,
  invalidateGraphCacheForUser,
  computeLocalAdamicAdarRecommendations,
  computePostTrendingVelocityScore,
  scoreBM25FieldMatch,
  searchAndRankPosts,
  searchAndRankPeople,
  searchAndRankRooms,
  computeRoomVelocityAndAffinityScore,
  computeRelatedSocialPosts,
  rankCommentsByWilsonScore,
  computeDynamicTrendingTopics,
  DISCOVER_TOPIC_TAXONOMY,
  resolveDiscoverTopicDefinition,
  inferCanonicalPostCategory,
  scorePostTopicRelevance,
  scoreRoomTopicRelevance,
};
export type { TwoTowerPostSignal, DynamicTrendingTopic, DiscoverTopicDefinition };

import { clientEnv } from './clientEnv.ts';
import {
  ADMIN_AUDIT_LOG_COLUMNS,
  CAMPUS_ANNOUNCEMENT_COLUMNS,
  COMMUNITY_ROOM_CORE_COLUMNS,
  COMMUNITY_ROOM_EXTENDED_COLUMNS,
  createTimeoutSupabaseFetch,
  fetchWithTimeout,
  isMissingColumnError,
  logSupabaseWarn,
  MESSAGE_ANSWER_COLUMNS,
  MODERATION_REPORT_CORE_COLUMNS,
  MODERATION_REPORT_EXTENDED_COLUMNS,
  NOTIFICATION_COLUMNS,
  PLATFORM_SETTINGS_COLUMNS,
  POLL_OPTION_COLUMNS,
  POST_COMMENT_COLUMNS,
  PUBLIC_PROFILE_CORE_COLUMNS,
  PUBLIC_PROFILE_EXTENDED_COLUMNS,
  ROOM_MESSAGE_COLUMNS,
  ROOM_PERSONA_COLUMNS,
  runSupabaseRead,
  SOCIAL_POST_CORE_COLUMNS,
  SOCIAL_POST_EXTENDED_COLUMNS,
} from './supabaseResilience.ts';

const supabaseUrl = clientEnv.supabaseUrl;
const supabaseAnonKey = clientEnv.supabaseAnonKey;

export const isSupabaseConfigured = clientEnv.isSupabaseConfigured;

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
      global: {
        fetch: createTimeoutSupabaseFetch(12_000),
      },
      realtime: {
        params: {
          eventsPerSecond: 20,
        },
      },
    })
  : null;

const SENDER_TOKEN_STORAGE_KEY = 'bopoi_anon_sender_token';

const EXTENDED_SCHEMA_COOLDOWN_MS = 10 * 60_000;
const extendedColumnCooldownUntil = new Map<string, number>();

function isExtendedSchemaBlocked(key: string): boolean {
  const until = extendedColumnCooldownUntil.get(key) || 0;
  if (until <= Date.now()) {
    if (until > 0) extendedColumnCooldownUntil.delete(key);
    return false;
  }
  return true;
}

function blockExtendedSchemaTemporarily(key: string): void {
  extendedColumnCooldownUntil.set(key, Date.now() + EXTENDED_SCHEMA_COOLDOWN_MS);
}

/**
 * Formats an ISO timestamp into a human-readable relative string ('Just now', '5m ago', '2h ago', '3d ago')
 */
export function formatRelativeTime(isoOrDate?: string | number | null): string {
  if (!isoOrDate) return 'Just now';
  const ts = typeof isoOrDate === 'number' ? isoOrDate : new Date(isoOrDate).getTime();
  if (Number.isNaN(ts)) return String(isoOrDate);
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 604800) return `${Math.floor(diffSec / 86400)}d ago`;
  return new Date(ts).toLocaleDateString();
}

let cachedAccessToken: string | null = null;
let cachedSessionUserId: string | null = null;
let cachedSessionInitialized = false;
let inFlightSessionPromise: Promise<{ access_token?: string; user?: { id?: string } } | null> | null = null;

if (supabase) {
  supabase.auth.onAuthStateChange((event, session) => {
    cachedAccessToken = session?.access_token ?? null;
    cachedSessionUserId = session?.user?.id ?? null;
    cachedSessionInitialized = true;
    if (event === 'SIGNED_OUT' || !session?.user) {
      cachedAccessToken = null;
      cachedSessionUserId = null;
    }
  });
}

export function getCachedSessionUserId(): string | null {
  return cachedSessionUserId;
}

export function clearCachedSupabaseSession(): void {
  cachedAccessToken = null;
  cachedSessionUserId = null;
  cachedSessionInitialized = true;
}

export function hasStoredSupabaseAuthToken(): boolean {
  if (typeof window === 'undefined' || !isSupabaseConfigured) return false;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('sb-') && k.endsWith('-auth-token')) {
        const raw = localStorage.getItem(k);
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        if (parsed && (parsed.access_token || parsed.refresh_token || parsed?.currentSession?.access_token)) {
          return true;
        }
      }
    }
  } catch (err) {
    logSupabaseWarn('read_stored_auth_token', err);
  }
  return false;
}

export async function getCoalescedSession(): Promise<{
  access_token?: string;
  user?: { id?: string };
} | null> {
  if (!supabase) return null;
  if (inFlightSessionPromise) return inFlightSessionPromise;
  inFlightSessionPromise = supabase.auth
    .getSession()
    .then(({ data, error }) => {
      const s = !error ? (data?.session ?? null) : null;
      cachedAccessToken = s?.access_token ?? null;
      cachedSessionUserId = s?.user?.id ?? null;
      cachedSessionInitialized = true;
      return s;
    })
    .catch((err) => {
      logSupabaseWarn('get_coalesced_session', err);
      cachedAccessToken = null;
      cachedSessionUserId = null;
      cachedSessionInitialized = true;
      return null;
    })
    .finally(() => {
      inFlightSessionPromise = null;
    });
  return inFlightSessionPromise;
}

const unavailableApiRoutes = new Set<string>();

export function isApiRouteUnavailable(path: string): boolean {
  const basePath = path.split('?')[0];
  return unavailableApiRoutes.has(basePath);
}

export function markApiRouteUnavailable(path: string, status?: number): void {
  if (status === 404 || status === 405) {
    unavailableApiRoutes.add(path.split('?')[0]);
  }
}

async function fetchPublicCacheJson<T>(path: string, timeoutMs = 4500): Promise<T | null> {
  if (typeof window === 'undefined' || isApiRouteUnavailable(path)) return null;
  try {
    const res = await fetchWithTimeout(path, { method: 'GET' }, timeoutMs);
    if (res.status === 404 || res.status === 405) {
      markApiRouteUnavailable(path, res.status);
      return null;
    }
    if (!res.ok) return null;
    const json = (await res.json()) as { ok?: boolean } & T;
    if (!json || json.ok !== true) return null;
    return json;
  } catch {
    return null;
  }
}

export function invalidateServerCache(
  scopes: Array<'feed' | 'rooms' | 'profiles' | 'answers'>
): void {
  if (typeof window === 'undefined' || scopes.length === 0) return;
  if (isApiRouteUnavailable('/api/cache/invalidate')) return;
  void (async () => {
    try {
      const authHeaders = await getSupabaseAuthHeaders();
      if (supabase && !authHeaders.Authorization) return;
      const res = await fetchWithTimeout(
        '/api/cache/invalidate',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...authHeaders,
          },
          body: JSON.stringify({ scopes }),
        },
        3000
      );
      if (res.status === 404 || res.status === 405) {
        markApiRouteUnavailable('/api/cache/invalidate', res.status);
      }
    } catch {
      // Non-blocking best-effort cache invalidation
    }
  })();
}

export async function getSupabaseAuthHeaders(): Promise<Record<string, string>> {
  if (!supabase) return {};
  if (cachedAccessToken) {
    return { Authorization: `Bearer ${cachedAccessToken}` };
  }
  if (!cachedSessionInitialized) {
    const session = await getCoalescedSession();
    if (session?.access_token) {
      return { Authorization: `Bearer ${session.access_token}` };
    }
  }
  return {};
}

/**
 * Generates or retrieves a persistent anonymous client token so unauthenticated
 * senders can view and reply to their 1-on-1 private convos via RPC.
 */
export function getOrCreateAnonymousSenderToken(): string {
  if (typeof window === 'undefined') return 'server_anon_token';
  try {
    const existing = localStorage.getItem(SENDER_TOKEN_STORAGE_KEY);
    if (existing && existing.length >= 20) return existing;
    let secureRandom = '';
    if (typeof window.crypto !== 'undefined' && typeof window.crypto.randomUUID === 'function') {
      secureRandom = window.crypto.randomUUID().replace(/-/g, '');
    } else if (typeof window.crypto !== 'undefined' && typeof window.crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      window.crypto.getRandomValues(bytes);
      secureRandom = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    } else {
      throw new Error('Web Crypto API unavailable');
    }
    const token = `anon_${secureRandom}`;
    localStorage.setItem(SENDER_TOKEN_STORAGE_KEY, token);
    return token;
  } catch (err) {
    logSupabaseWarn('anon_sender_token_storage', err);
    const fallbackHex = Array.from({ length: 24 }, () =>
      Math.floor(Math.random() * 16).toString(16)
    ).join('');
    return `anon_${Date.now().toString(36)}_${fallbackHex}`;
  }
}

const ADMIN_USER_OVERRIDES_KEY = 'bopoi_admin_user_overrides';
const ADMIN_CREATED_USERS_KEY = 'bopoi_admin_created_users';
const ADMIN_DELETED_USERS_KEY = 'bopoi_admin_deleted_users';
const ADMIN_ROOM_OVERRIDES_KEY = 'bopoi_admin_room_overrides';
const ADMIN_DELETED_ROOMS_KEY = 'bopoi_admin_deleted_rooms';
const ADMIN_DELETED_ROOM_MSGS_KEY = 'bopoi_admin_deleted_room_msgs';
const ADMIN_POST_OVERRIDES_KEY = 'bopoi_admin_post_overrides';
const ADMIN_DELETED_POSTS_KEY = 'bopoi_admin_deleted_posts';
const ADMIN_DELETED_COMMENTS_KEY = 'bopoi_admin_deleted_comments';
const ADMIN_DELETED_ANON_MSGS_KEY = 'bopoi_admin_deleted_anon_msgs';
const ADMIN_DELETED_ANSWERS_KEY = 'bopoi_admin_deleted_answers';

function readJsonMap<T>(key: string): Record<string, T> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : {};
  } catch (err) {
    logSupabaseWarn('read_json_map', err, { key });
    return {};
  }
}

function writeJsonMap<T>(key: string, map: Record<string, T>): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(key, JSON.stringify(map));
  } catch (err) {
    logSupabaseWarn('write_json_map', err, { key });
  }
}

function readStringSet(key: string): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = localStorage.getItem(key);
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr : []);
  } catch (err) {
    logSupabaseWarn('read_string_set', err, { key });
    return new Set();
  }
}

function addToStringSet(key: string, values: string[]): void {
  if (typeof window === 'undefined') return;
  const set = readStringSet(key);
  values.forEach((v) => {
    if (v) set.add(v);
  });
  try {
    localStorage.setItem(key, JSON.stringify(Array.from(set)));
  } catch (err) {
    logSupabaseWarn('add_string_set', err, { key });
  }
}

function removeFromStringSet(key: string, values: string[]): void {
  if (typeof window === 'undefined') return;
  const set = readStringSet(key);
  values.forEach((v) => set.delete(v));
  try {
    localStorage.setItem(key, JSON.stringify(Array.from(set)));
  } catch (err) {
    logSupabaseWarn('remove_string_set', err, { key });
  }
}

export function getAdminUserOverrides(): Record<string, Partial<UserProfile>> {
  return readJsonMap<Partial<UserProfile>>(ADMIN_USER_OVERRIDES_KEY);
}

export function saveAdminUserOverride(keys: string[], patch: Partial<UserProfile>): void {
  const map = getAdminUserOverrides();
  keys.forEach((rawKey) => {
    const k = rawKey?.trim();
    if (!k) return;
    map[k] = { ...(map[k] || {}), ...patch };
    map[k.toLowerCase()] = { ...(map[k.toLowerCase()] || {}), ...patch };
  });
  writeJsonMap(ADMIN_USER_OVERRIDES_KEY, map);
}

export function getAdminCreatedUsers(): UserProfile[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(ADMIN_CREATED_USERS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    logSupabaseWarn('get_admin_created_users', err);
    return [];
  }
}

export function saveAdminCreatedUser(newUser: UserProfile): void {
  if (typeof window === 'undefined') return;
  const existing = getAdminCreatedUsers().filter(
    (u) => u.id !== newUser.id && u.username.toLowerCase() !== newUser.username.toLowerCase()
  );
  try {
    localStorage.setItem(ADMIN_CREATED_USERS_KEY, JSON.stringify([newUser, ...existing]));
  } catch (err) {
    logSupabaseWarn('save_admin_created_user', err);
  }
  removeFromStringSet(ADMIN_DELETED_USERS_KEY, [
    newUser.id,
    newUser.username,
    newUser.username.toLowerCase(),
  ]);
}

export function markAdminDeletedUser(keys: string[]): void {
  const normalized = keys.flatMap((k) => (k ? [k, k.toLowerCase()] : []));
  addToStringSet(ADMIN_DELETED_USERS_KEY, normalized);
  if (typeof window !== 'undefined') {
    const remaining = getAdminCreatedUsers().filter(
      (u) => !normalized.includes(u.id) && !normalized.includes(u.username.toLowerCase())
    );
    try {
      localStorage.setItem(ADMIN_CREATED_USERS_KEY, JSON.stringify(remaining));
    } catch (err) {
      logSupabaseWarn('mark_admin_deleted_user', err);
    }
  }
}

export function getAdminRoomOverrides(): Record<string, Partial<CommunityRoom>> {
  return readJsonMap<Partial<CommunityRoom>>(ADMIN_ROOM_OVERRIDES_KEY);
}

export function saveAdminRoomOverride(
  roomId: string,
  patch: Partial<CommunityRoom>,
  roomName?: string
): void {
  if (!roomId) return;
  const map = getAdminRoomOverrides();
  map[roomId] = { ...(map[roomId] || {}), ...patch };
  const cleanName = (roomName || patch.name || '').trim().toLowerCase();
  if (cleanName) {
    const nameKey = `name:${cleanName}`;
    map[nameKey] = { ...(map[nameKey] || {}), ...patch };
  }
  writeJsonMap(ADMIN_ROOM_OVERRIDES_KEY, map);
}

/**
 * Uploads a base64 room icon (`img:data:image/...` or `data:image/...`) to Supabase Storage
 * (`avatars` bucket under `room-icons/`) if possible, returning `img:<publicUrl>`.
 * Gracefully falls back to the compact data URL if Storage is unavailable or blocked by RLS.
 */
export async function uploadRoomIconToSupabaseStorage(
  iconEmoji: string,
  roomKey?: string
): Promise<string> {
  const raw = (iconEmoji || '').trim();
  const cleanUrl = raw.startsWith('img:') ? raw.slice(4) : raw;
  const safeCleanUrl = sanitizeSafeMediaUrl(cleanUrl, {
    allowDataImage: true,
    allowDataVideo: false,
    allowRelativeApiMedia: true,
  });
  if (!safeCleanUrl || !safeCleanUrl.startsWith('data:image/')) {
    return safeCleanUrl ? `img:${safeCleanUrl}` : raw;
  }
  if (!supabase) {
    return `img:${safeCleanUrl}`;
  }

  try {
    const parts = safeCleanUrl.split(',');
    if (parts.length < 2) return `img:${safeCleanUrl}`;
    const meta = parts[0];
    const base64 = parts[1];
    const mimeMatch = meta.match(/data:(image\/(?:png|jpeg|jpg|webp|gif|avif));base64/i);
    if (!mimeMatch) return 'svg:campus-life';
    const mimeType = mimeMatch[1].toLowerCase();
    const ext = mimeType.includes('png')
      ? 'png'
      : mimeType.includes('jpeg') || mimeType.includes('jpg')
      ? 'jpg'
      : mimeType.includes('gif')
      ? 'gif'
      : 'webp';

    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: mimeType });

    const safeRoomKey = (roomKey || 'room')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 36);
    const filePath = `room-icons/${safeRoomKey}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 7)}.${ext}`;

    const { error: uploadErr } = await supabase.storage
      .from('avatars')
      .upload(filePath, blob, {
        contentType: mimeType,
        upsert: true,
      });

    if (!uploadErr) {
      const { data: pubData } = supabase.storage.from('avatars').getPublicUrl(filePath);
      if (pubData?.publicUrl) {
        return `img:${pubData.publicUrl}`;
      }
    }
  } catch (err) {
    logSupabaseWarn('upload_room_icon_storage', err);
  }

  return raw.startsWith('img:') ? raw : `img:${raw}`;
}

/**
 * Reliably persists a room's profile icon (`icon_emoji` & `icon_bg`) to Supabase `public.community_rooms`
 * using RPC -> direct table update by ID -> direct table update by room name -> server fallback.
 */
export async function persistRoomIconToDatabase(params: {
  roomId: string;
  roomName?: string;
  iconEmoji: string;
  iconBg: string;
}): Promise<{ finalIconEmoji: string; persistedToDb: boolean }> {
  const finalIconEmoji = await uploadRoomIconToSupabaseStorage(
    params.iconEmoji,
    params.roomId
  );

  saveAdminRoomOverride(
    params.roomId,
    { iconEmoji: finalIconEmoji, iconBg: params.iconBg },
    params.roomName
  );

  let persistedToDb = false;
  const isUuid = /^[0-9a-f-]{36}$/i.test(params.roomId);

  if (supabase) {
    // 1. Try SECURITY DEFINER RPC first if available
    if (isUuid) {
      try {
        const { data: rpcOk, error: rpcErr } = await supabase.rpc(
          'update_community_room_icon',
          {
            p_room_id: params.roomId,
            p_icon_emoji: finalIconEmoji,
            p_icon_bg: params.iconBg,
          }
        );
        if (!rpcErr && rpcOk !== false) {
          persistedToDb = true;
        }
      } catch (err) {
        logSupabaseWarn('room_icon_rpc_fallback', err);
      }
    }

    // 2. Direct update on public.community_rooms by UUID (no updated_at column!)
    if (!persistedToDb && isUuid) {
      try {
        const { data: updatedRows, error: updateErr } = await supabase
          .from('community_rooms')
          .update({
            icon_emoji: finalIconEmoji,
            icon_bg: params.iconBg,
          })
          .eq('id', params.roomId)
          .select('id');

        if (!updateErr && Array.isArray(updatedRows) && updatedRows.length > 0) {
          persistedToDb = true;
        }
      } catch (err) {
        logSupabaseWarn('room_icon_direct_update', err);
      }
    }

    // 3. Fallback: match by room name if roomId was temporary or 0 rows matched by ID
    if (!persistedToDb && params.roomName?.trim()) {
      try {
        const { data: byNameRows, error: byNameErr } = await supabase
          .from('community_rooms')
          .update({
            icon_emoji: finalIconEmoji,
            icon_bg: params.iconBg,
          })
          .ilike('name', params.roomName.trim())
          .select('id');

        if (!byNameErr && Array.isArray(byNameRows) && byNameRows.length > 0) {
          persistedToDb = true;
        }
      } catch (err) {
        logSupabaseWarn('room_icon_name_update', err);
      }
    }
  }

  // 4. Server-side fallback route (uses SUPABASE_SERVICE_ROLE_KEY when configured)
  if (!persistedToDb && typeof window !== 'undefined' && !isApiRouteUnavailable('/api/rooms/sync-icon')) {
    try {
      const authHeaders = await getSupabaseAuthHeaders();
      const res = await fetchWithTimeout(
        '/api/rooms/sync-icon',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({
            roomId: params.roomId,
            roomName: params.roomName,
            iconEmoji: finalIconEmoji,
            iconBg: params.iconBg,
          }),
        },
        8_000
      );
      markApiRouteUnavailable('/api/rooms/sync-icon', res.status);
      if (res.ok) {
        const json = await res.json();
        if (json?.persisted) {
          persistedToDb = true;
        }
      }
    } catch (err) {
      logSupabaseWarn('room_icon_api_fallback', err);
    }
  }

  return { finalIconEmoji, persistedToDb };
}

export function markAdminDeletedRoom(roomId: string): void {
  addToStringSet(ADMIN_DELETED_ROOMS_KEY, [roomId]);
}

export function unmarkAdminDeletedRoom(roomId: string): void {
  removeFromStringSet(ADMIN_DELETED_ROOMS_KEY, [roomId]);
}

export async function ensureRoomMembershipInSupabase(
  roomId: string,
  shouldJoin: boolean,
  fallbackUserId?: string
): Promise<{ ok: boolean; error?: unknown }> {
  if (!supabase || !/^[0-9a-f-]{36}$/i.test(roomId)) {
    return { ok: false, error: new Error('Supabase client or room ID unavailable') };
  }
  const sb = supabase;
  try {
    const session = await getCoalescedSession();
    const uid =
      session?.user?.id && /^[0-9a-f-]{36}$/i.test(session.user.id)
        ? session.user.id
        : fallbackUserId && /^[0-9a-f-]{36}$/i.test(fallbackUserId)
        ? fallbackUserId
        : '';
    if (!uid) {
      return { ok: false, error: new Error('Authenticated user ID unavailable for room membership') };
    }

    if (shouldJoin) {
      const { error } = await sb
        .from('room_memberships')
        .upsert(
          { room_id: roomId, user_id: uid },
          { onConflict: 'room_id,user_id', ignoreDuplicates: true }
        );
      if (error) {
        logSupabaseWarn('ensure_room_membership_join', error, { roomId });
        return { ok: false, error };
      }
      return { ok: true };
    }

    const { error } = await sb
      .from('room_memberships')
      .delete()
      .match({ room_id: roomId, user_id: uid });
    if (error) {
      logSupabaseWarn('ensure_room_membership_leave', error, { roomId });
      return { ok: false, error };
    }
    return { ok: true };
  } catch (err) {
    logSupabaseWarn('ensure_room_membership_exception', err, { roomId, shouldJoin });
    return { ok: false, error: err };
  }
}

export function markAdminDeletedRoomMessage(messageId: string): void {
  addToStringSet(ADMIN_DELETED_ROOM_MSGS_KEY, [messageId]);
  removeLocalRoomMessageBackup(messageId);
}

export function getAdminPostOverrides(): Record<string, Partial<SocialPost>> {
  return readJsonMap<Partial<SocialPost>>(ADMIN_POST_OVERRIDES_KEY);
}

export function saveAdminPostOverride(postId: string, patch: Partial<SocialPost>): void {
  if (!postId) return;
  const map = getAdminPostOverrides();
  map[postId] = { ...(map[postId] || {}), ...patch };
  writeJsonMap(ADMIN_POST_OVERRIDES_KEY, map);
}

export function markAdminDeletedPost(postId: string): void {
  addToStringSet(ADMIN_DELETED_POSTS_KEY, [postId]);
}

export function unmarkAdminDeletedPost(postId: string): void {
  removeFromStringSet(ADMIN_DELETED_POSTS_KEY, [postId]);
}

export function markAdminDeletedComment(commentId: string): void {
  addToStringSet(ADMIN_DELETED_COMMENTS_KEY, [commentId]);
}

export function markAdminDeletedAnonMessage(messageId: string): void {
  addToStringSet(ADMIN_DELETED_ANON_MSGS_KEY, [messageId]);
}

export function markAdminDeletedAnswer(messageIdOrAnswerId: string): void {
  addToStringSet(ADMIN_DELETED_ANSWERS_KEY, [messageIdOrAnswerId]);
}

/**
 * Fetch real Social Posts (with Poll Options, Comments, Likes, Bookmarks, and User Votes) from Supabase
 */
export async function fetchSupabaseSocialPosts(
  currentUserId?: string,
  options?: { limit?: number; beforeCreatedAt?: string }
): Promise<SocialPost[] | null> {
  if (!supabase) return null;
  const sb = supabase;
  try {
    const batchLimit = Math.min(180, Math.max(30, options?.limit || 60));

    const runPostQuery = async (columns: string) => {
      let query = sb
        .from('social_posts')
        .select(
          `
          ${columns},
          poll_options (${POLL_OPTION_COLUMNS}),
          post_comments (${POST_COMMENT_COLUMNS})
        `
        )
        .order('created_at', { ascending: false })
        .order('created_at', { referencedTable: 'post_comments', ascending: true })
        .limit(batchLimit)
        .limit(30, { referencedTable: 'post_comments' });

      if (options?.beforeCreatedAt) {
        query = query.lt('created_at', options.beforeCreatedAt);
      }
      return query;
    };

    const qs = new URLSearchParams({ limit: String(batchLimit) });
    if (options?.beforeCreatedAt) qs.set('beforeCreatedAt', options.beforeCreatedAt);
    const cachedFeed = await fetchPublicCacheJson<{
      posts?: any[];
      pollCountsByPost?: Record<string, { optionCounts: Record<string, number>; total: number }>;
    }>(`/api/cache/feed?${qs.toString()}`);

    let postsRows: any[] | null = Array.isArray(cachedFeed?.posts) ? cachedFeed.posts : null;
    let error: any = null;

    if (!postsRows) {
      const directRes = await runSupabaseRead('fetch_social_posts', async () => {
        if (isExtendedSchemaBlocked('social_posts_extended')) {
          return runPostQuery(SOCIAL_POST_CORE_COLUMNS);
        }
        const res = await runPostQuery(SOCIAL_POST_EXTENDED_COLUMNS);
        if (res.error && isMissingColumnError(res.error)) {
          blockExtendedSchemaTemporarily('social_posts_extended');
          return runPostQuery(SOCIAL_POST_CORE_COLUMNS);
        }
        return res;
      });
      postsRows = directRes.data as any[] | null;
      error = directRes.error;
    }

    if (error || !postsRows) return null;

    let likedPostIds = new Set<string>();
    let bookmarkedPostIds = new Set<string>();
    let likedCommentIds = new Set<string>();
    let userPollVotes = new Map<string, string>();
    const authoritativePollCounts = new Map<
      string,
      { optionCounts: Map<string, number>; total: number }
    >();

    const validUuid = Boolean(
      currentUserId &&
        /^[0-9a-f-]{36}$/i.test(currentUserId) &&
        (!cachedSessionInitialized || !cachedSessionUserId || cachedSessionUserId === currentUserId)
    );
    const effectiveUserId = validUuid ? currentUserId : undefined;
    const loadedPostIds = postsRows.map((r: any) => String(r.id)).filter(Boolean);
    const loadedCommentIds = postsRows
      .flatMap((r: any) => (Array.isArray(r.post_comments) ? r.post_comments : []))
      .map((c: any) => String(c.id))
      .filter(Boolean)
      .slice(0, 500);
    const pollPostIds = postsRows
      .filter((r: any) => r.type === 'poll' && r.id)
      .map((r: any) => String(r.id));

    const safeEmpty = { data: [] as any[], error: null };
    const [userInteractions, allPollVotesRes] = await Promise.all([
      validUuid && loadedPostIds.length > 0
        ? Promise.all([
            Promise.resolve(
              sb
                .from('post_likes')
                .select('post_id')
                .eq('user_id', effectiveUserId)
                .in('post_id', loadedPostIds)
                .limit(500)
            ).catch(() => safeEmpty),
            Promise.resolve(
              sb
                .from('post_bookmarks')
                .select('post_id')
                .eq('user_id', effectiveUserId)
                .in('post_id', loadedPostIds)
                .limit(500)
            ).catch(() => safeEmpty),
            loadedCommentIds.length > 0
              ? Promise.resolve(
                  sb
                    .from('post_comment_likes')
                    .select('comment_id')
                    .eq('user_id', effectiveUserId)
                    .in('comment_id', loadedCommentIds)
                    .limit(500)
                ).catch(() => safeEmpty)
              : Promise.resolve(safeEmpty),
            pollPostIds.length > 0
              ? Promise.resolve(
                  sb
                    .from('poll_votes')
                    .select('post_id, option_id')
                    .eq('user_id', effectiveUserId)
                    .in('post_id', pollPostIds)
                    .limit(300)
                ).catch(() => safeEmpty)
              : Promise.resolve(safeEmpty),
          ])
        : Promise.resolve(null),
      !cachedFeed?.pollCountsByPost && pollPostIds.length > 0
        ? Promise.resolve(
            sb
              .from('poll_votes')
              .select('post_id, option_id, user_id')
              .in('post_id', pollPostIds)
              .limit(500)
          ).catch(() => ({ data: null, error: null } as any))
        : Promise.resolve({ data: null, error: null } as any),
    ]);

    if (userInteractions) {
      const [likesRes, bookmarksRes, commentLikesRes, pollVotesRes] = userInteractions;
      likesRes.data?.forEach((r: any) => likedPostIds.add(r.post_id));
      bookmarksRes.data?.forEach((r: any) => bookmarkedPostIds.add(r.post_id));
      commentLikesRes.data?.forEach((r: any) => likedCommentIds.add(r.comment_id));
      pollVotesRes.data?.forEach((r: any) => userPollVotes.set(r.post_id, r.option_id));
    }

    if (cachedFeed?.pollCountsByPost) {
      Object.entries(cachedFeed.pollCountsByPost).forEach(([postKey, agg]) => {
        if (!agg || typeof agg !== 'object') return;
        const optionCounts = new Map<string, number>();
        Object.entries(agg.optionCounts || {}).forEach(([optId, count]) => {
          optionCounts.set(optId, Number(count) || 0);
        });
        authoritativePollCounts.set(postKey, {
          optionCounts,
          total: Number(agg.total) || 0,
        });
      });
    } else if (allPollVotesRes && !allPollVotesRes.error && Array.isArray(allPollVotesRes.data)) {
      const perPostVoterMap = new Map<string, Map<string, string>>();
      for (const voteRow of allPollVotesRes.data as any[]) {
        if (!voteRow?.post_id || !voteRow?.option_id || !voteRow?.user_id) continue;
        const postKey = String(voteRow.post_id);
        const userKey = String(voteRow.user_id);
        const optionKey = String(voteRow.option_id);
        let voterMap = perPostVoterMap.get(postKey);
        if (!voterMap) {
          voterMap = new Map<string, string>();
          perPostVoterMap.set(postKey, voterMap);
        }
        voterMap.set(userKey, optionKey);
        if (validUuid && userKey === effectiveUserId) {
          userPollVotes.set(postKey, optionKey);
        }
      }
      perPostVoterMap.forEach((voterMap, postKey) => {
        const optionCounts = new Map<string, number>();
        voterMap.forEach((optId) => {
          optionCounts.set(optId, (optionCounts.get(optId) ?? 0) + 1);
        });
        authoritativePollCounts.set(postKey, {
          optionCounts,
          total: voterMap.size,
        });
      });
    }

    const deletedPosts = readStringSet(ADMIN_DELETED_POSTS_KEY);
    const deletedComments = readStringSet(ADMIN_DELETED_COMMENTS_KEY);
    const postOverrides = getAdminPostOverrides();
    const userOverrides = getAdminUserOverrides();

    return postsRows
      .filter((row: any) => !deletedPosts.has(row.id))
      .map((row: any): SocialPost => {
        const createdTs = new Date(row.created_at).getTime() || Date.now();
        const rawOptions = Array.isArray(row.poll_options) ? row.poll_options : [];
        const authCounts = authoritativePollCounts.get(row.id);
        const sortedOptions = [...rawOptions]
          .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
          .map((o: any) => ({
            id: o.id,
            text: o.text,
            votes: authCounts
              ? authCounts.optionCounts.get(o.id) ?? 0
              : Math.max(0, o.votes ?? 0),
          }));

        const optionsSum = sortedOptions.reduce((sum, o) => sum + (o.votes || 0), 0);
        const resolvedPollTotal = authCounts
          ? authCounts.total
          : sortedOptions.length > 0
          ? optionsSum
          : Math.max(0, row.poll_total_votes ?? 0);

        const rawComments = Array.isArray(row.post_comments) ? row.post_comments : [];
        const mappedComments: SocialComment[] = [...rawComments]
          .filter((c: any) => !deletedComments.has(c.id))
          .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
          .map((c: any) => {
            const parsedCommentMedia = parseRoomMessageMedia(c.text);
            return {
              id: c.id,
              postId: c.post_id,
              authorName: c.author_name,
              authorUsername: c.author_username,
              authorAvatar: c.author_avatar || undefined,
              authorCampus: c.author_campus || undefined,
              isAnonymous: Boolean(c.is_anonymous),
              text: parsedCommentMedia.text,
              mediaUrl: parsedCommentMedia.mediaUrl,
              mediaType: parsedCommentMedia.mediaType,
              createdAt: formatRelativeTime(c.created_at),
              createdTimestamp: new Date(c.created_at).getTime() || Date.now(),
              likes: c.likes_count ?? 0,
              hasLiked: likedCommentIds.has(c.id),
              parentId: c.parent_id || undefined,
              replyToAuthor: c.reply_to_author || undefined,
              replyToUsername: c.reply_to_username || undefined,
            };
          });

        const pOverride = postOverrides[row.id] || {};
        const uOverride = stripSensitiveUserOverrideFields(
          (row.author_user_id && userOverrides[row.author_user_id]) ||
            (row.author_username && userOverrides[String(row.author_username).toLowerCase()]) ||
            {}
        );

        const rawContent = pOverride.content ?? row.content;
        const decodedPostEnvelope = decodeSocialPostEnvelope(rawContent);

        return {
          id: row.id,
          type: row.type,
          authorName: uOverride.displayName || row.author_name,
          authorUsername: row.author_username,
          authorAvatar: uOverride.avatarUrl || row.author_avatar || undefined,
          authorCampus: uOverride.campus || row.author_campus || undefined,
          authorUserId: row.author_user_id || undefined,
          authorIsVerified: Boolean(row.author_is_verified),
          isAnonymous: Boolean(row.is_anonymous),
          category: inferCanonicalPostCategory({
            category: pOverride.category ?? (row.category || 'Campus Life'),
            title: pOverride.title !== undefined ? pOverride.title : row.title || undefined,
            content: decodedPostEnvelope.text,
            hashtags: Array.isArray(row.hashtags) ? row.hashtags : [],
            pollOptions: sortedOptions,
          }),
          title: pOverride.title !== undefined ? pOverride.title : row.title || undefined,
          content: decodedPostEnvelope.text,
          mediaUrl:
            decodedPostEnvelope.mediaUrl ||
            sanitizeSafeMediaUrl(row.media_url, {
              allowDataImage: true,
              allowDataVideo: true,
              allowRelativeApiMedia: true,
            }) ||
            undefined,
          mediaType: decodedPostEnvelope.mediaType || row.media_type || undefined,
          quotedPostId: decodedPostEnvelope.quotedPostId || undefined,
          quotedPostSnapshot: decodedPostEnvelope.quotedPostSnapshot || undefined,
          hashtags: Array.isArray(row.hashtags) ? row.hashtags : [],
          createdAt: formatRelativeTime(row.created_at),
          createdTimestamp: createdTs,
          likes: row.likes_count ?? 0,
          hasLiked: likedPostIds.has(row.id),
          commentsCount: mappedComments.length,
          sharesCount: row.shares_count ?? 0,
          isBookmarked: bookmarkedPostIds.has(row.id),
          isPinned: pOverride.isPinned !== undefined ? pOverride.isPinned : Boolean(row.is_pinned),
          isFeatured:
            pOverride.isFeatured !== undefined ? pOverride.isFeatured : Boolean(row.is_featured),
          pollOptions: sortedOptions.length > 0 ? sortedOptions : undefined,
          pollTotalVotes: resolvedPollTotal,
          userVotedOptionId: userPollVotes.get(row.id),
          pollExpiresIn: row.poll_expires_in || undefined,
          comments: mappedComments,
        };
      });
  } catch (err) {
    logSupabaseWarn('fetch_social_posts', err);
    return null;
  }
}

const ROOM_MEDIA_ENVELOPE_REGEX = /^\s*\[BOPOI_MEDIA:(image|video|gif)\|([^\]]+)\]\r?\n?([\s\S]*)$/;
const POST_QUOTE_ENVELOPE_REGEX = /^\[BOPOI_QUOTE:([^\]]+)\]\n?([\s\S]*)$/;

export function encodeSocialPostEnvelope(
  text: string,
  options?: {
    mediaUrl?: string;
    mediaType?: 'image' | 'video' | 'gif';
    quotedPostSnapshot?: any;
  }
): string {
  let out = text || '';
  if (options?.mediaUrl) {
    const resolvedType: 'image' | 'video' | 'gif' =
      options.mediaType === 'video' ? 'video' : options.mediaType === 'gif' ? 'gif' : 'image';
    out = `[BOPOI_MEDIA:${resolvedType}|${options.mediaUrl}]\n${out}`;
  }
  if (options?.quotedPostSnapshot && options.quotedPostSnapshot.id) {
    const compact = {
      id: options.quotedPostSnapshot.id,
      type: options.quotedPostSnapshot.type,
      authorName: options.quotedPostSnapshot.authorName,
      authorUsername: options.quotedPostSnapshot.authorUsername,
      authorAvatar: options.quotedPostSnapshot.authorAvatar,
      authorCampus: options.quotedPostSnapshot.authorCampus,
      isAnonymous: Boolean(options.quotedPostSnapshot.isAnonymous),
      title: options.quotedPostSnapshot.title,
      content: String(options.quotedPostSnapshot.content || '').slice(0, 240),
      mediaUrl: options.quotedPostSnapshot.mediaUrl,
      mediaType: options.quotedPostSnapshot.mediaType,
      createdAt: options.quotedPostSnapshot.createdAt,
    };
    const encoded = encodeURIComponent(JSON.stringify(compact));
    out = `[BOPOI_QUOTE:${encoded}]\n${out}`;
  }
  return out;
}

export function decodeSocialPostEnvelope(rawText?: string | null): {
  text: string;
  mediaUrl?: string;
  mediaType?: 'image' | 'video' | 'gif';
  quotedPostId?: string;
  quotedPostSnapshot?: any;
} {
  let remaining = String(rawText || '');
  let quotedPostSnapshot: any = undefined;
  let quotedPostId: string | undefined = undefined;
  let mediaUrl: string | undefined = undefined;
  let mediaType: 'image' | 'video' | 'gif' | undefined = undefined;

  for (let pass = 0; pass < 2; pass++) {
    const quoteMatch = remaining.match(POST_QUOTE_ENVELOPE_REGEX);
    if (quoteMatch) {
      try {
        const parsed = JSON.parse(decodeURIComponent(quoteMatch[1]));
        if (parsed && parsed.id) {
          const safeQuoteMedia = sanitizeSafeMediaUrl(parsed.mediaUrl, {
            allowDataImage: true,
            allowDataVideo: true,
            allowRelativeApiMedia: true,
          });
          const rawQuoteAvatar =
            typeof parsed.authorAvatar === 'string' ? parsed.authorAvatar : undefined;
          const safeQuoteAvatar =
            rawQuoteAvatar && rawQuoteAvatar.startsWith('bopoi-char:')
              ? rawQuoteAvatar
              : sanitizeSafeMediaUrl(rawQuoteAvatar, { allowDataVideo: false });
          quotedPostSnapshot = {
            ...parsed,
            mediaUrl: safeQuoteMedia,
            authorAvatar: safeQuoteAvatar,
          };
          quotedPostId = String(parsed.id);
        }
      } catch (err) {
        logSupabaseWarn('decode_post_quote_token', err);
      }
      remaining = quoteMatch[2] || '';
      continue;
    }

    const mediaMatch = remaining.match(ROOM_MEDIA_ENVELOPE_REGEX);
    if (mediaMatch) {
      const safeMedia = sanitizeSafeMediaUrl(mediaMatch[2], {
        allowDataImage: true,
        allowDataVideo: true,
        allowRelativeApiMedia: true,
      });
      if (safeMedia) {
        mediaType = mediaMatch[1] === 'video' ? 'video' : mediaMatch[1] === 'gif' ? 'gif' : 'image';
        mediaUrl = safeMedia;
      }
      remaining = mediaMatch[3] || '';
      continue;
    }
    break;
  }

  return {
    text: remaining,
    mediaUrl,
    mediaType,
    quotedPostId,
    quotedPostSnapshot,
  };
}

export function encodeRoomMessageWithMedia(
  text: string,
  mediaUrl?: string,
  mediaType?: 'image' | 'video' | 'gif'
): string {
  if (!mediaUrl) return text;
  const resolvedType: 'image' | 'video' | 'gif' =
    mediaType === 'video' ? 'video' : mediaType === 'gif' ? 'gif' : 'image';
  return `[BOPOI_MEDIA:${resolvedType}|${mediaUrl}]\n${text || ''}`;
}

export function parseRoomMessageMedia(
  rawText?: string | null,
  rowMediaUrl?: string | null,
  rowMediaType?: string | null
): {
  text: string;
  mediaUrl?: string;
  mediaType?: 'image' | 'video' | 'gif';
} {
  const str = String(rawText || '');
  const match = str.match(ROOM_MEDIA_ENVELOPE_REGEX);
  if (match) {
    const safeUrl = sanitizeSafeMediaUrl(match[2], {
      allowDataImage: true,
      allowDataVideo: true,
      allowRelativeApiMedia: true,
    });
    return {
      mediaType: match[1] === 'video' ? 'video' : match[1] === 'gif' ? 'gif' : 'image',
      mediaUrl: safeUrl,
      text: match[3] || '',
    };
  }
  const safeRowUrl = sanitizeSafeMediaUrl(rowMediaUrl, {
    allowDataImage: true,
    allowDataVideo: true,
    allowRelativeApiMedia: true,
  });
  if (safeRowUrl) {
    return {
      text: str,
      mediaUrl: safeRowUrl,
      mediaType: rowMediaType === 'video' ? 'video' : rowMediaType === 'gif' ? 'gif' : 'image',
    };
  }
  return { text: str };
}

const LOCAL_ROOM_MESSAGES_BACKUP_KEY = 'bopoi_room_messages_backup_v1';

export function getLocalRoomMessagesBackup(): Record<string, RoomMessage[]> {
  return readJsonMap<RoomMessage[]>(LOCAL_ROOM_MESSAGES_BACKUP_KEY);
}

export function saveLocalRoomMessageBackup(roomId: string, msg: RoomMessage): void {
  if (!roomId || !msg?.id) return;
  const map = getLocalRoomMessagesBackup();
  const list = Array.isArray(map[roomId]) ? [...map[roomId]] : [];
  const existingIdx = list.findIndex(
    (m) =>
      m.id === msg.id ||
      (m.id.startsWith('rm_') &&
        m.text === msg.text &&
        (m.mediaUrl || '') === (msg.mediaUrl || '') &&
        m.authorName === msg.authorName &&
        Math.abs(m.createdTimestamp - msg.createdTimestamp) < 60000)
  );
  if (existingIdx !== -1) {
    list[existingIdx] = { ...list[existingIdx], ...msg };
  } else {
    list.push(msg);
  }
  // Keep latest 40 messages per room to respect localStorage quota
  map[roomId] = list.slice(-40);
  writeJsonMap(LOCAL_ROOM_MESSAGES_BACKUP_KEY, map);
}

export function removeLocalRoomMessageBackup(messageId: string, roomId?: string): void {
  if (!messageId) return;
  const map = getLocalRoomMessagesBackup();
  let changed = false;
  for (const rId of Object.keys(map)) {
    if (roomId && rId !== roomId) continue;
    const list = map[rId];
    if (Array.isArray(list)) {
      const filtered = list.filter((m) => m.id !== messageId);
      if (filtered.length !== list.length) {
        map[rId] = filtered;
        changed = true;
      }
    }
  }
  if (changed) {
    writeJsonMap(LOCAL_ROOM_MESSAGES_BACKUP_KEY, map);
  }
}

export function detectRoomMediaFileType(file: File): 'image' | 'video' | null {
  const mime = (file.type || '').toLowerCase();
  const ext = (file.name || '').split('.').pop()?.toLowerCase() || '';
  if (mime.includes('svg') || ext === 'svg' || ext === 'svgz') {
    return null;
  }
  if (['video/mp4', 'video/webm', 'video/quicktime', 'video/x-m4v', 'video/ogg', 'video/3gpp'].includes(mime)) {
    return 'video';
  }
  if (['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/heic', 'image/heif'].includes(mime)) {
    return 'image';
  }
  if (['mp4', 'webm', 'mov', 'm4v', 'ogv', '3gp', 'mkv'].includes(ext)) return 'video';
  if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'heif', 'avif', 'bmp'].includes(ext)) {
    return 'image';
  }
  return null;
}

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

function dataUrlToBlob(dataUrl: string, fallbackMime = 'image/jpeg'): Blob {
  const markerIdx = dataUrl.indexOf(';base64,');
  if (!dataUrl.startsWith('data:') || markerIdx === -1) {
    return new Blob([], { type: fallbackMime });
  }
  const mime = dataUrl.slice(5, markerIdx).split(';')[0].trim() || fallbackMime;
  const base64 = dataUrl.slice(markerIdx + 8);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

function compressImageToDataUrl(file: File, maxDimension = 1280, quality = 0.84): Promise<string> {
  if (file.type === 'image/gif') {
    return readFileAsDataUrl(file);
  }
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      let { width, height } = img;
      if (width > maxDimension || height > maxDimension) {
        if (width >= height) {
          height = Math.round((height * maxDimension) / width);
          width = maxDimension;
        } else {
          width = Math.round((width * maxDimension) / height);
          height = maxDimension;
        }
      }
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, width);
      canvas.height = Math.max(1, height);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        readFileAsDataUrl(file).then(resolve).catch(reject);
        return;
      }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const outMime = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
      resolve(canvas.toDataURL(outMime, quality));
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      readFileAsDataUrl(file).then(resolve).catch(reject);
    };
    img.src = objectUrl;
  });
}

/**
 * Uploads an image or video file for a Community Room message.
 * 1. Compresses images client-side.
 * 2. Attempts direct upload to Supabase Storage (`avatars` or `room-media` bucket) for a permanent CDN URL.
 * 3. Falls back to `/api/rooms/upload-media` (Server Media Store with HTTP 206 byte-range video streaming).
 * 4. Falls back to client dataUrl if offline.
 */
export async function uploadRoomMediaFile(
  file: File,
  roomId: string
): Promise<{ mediaUrl: string; mediaType: 'image' | 'video' }> {
  const detectedKind = detectRoomMediaFileType(file);
  if (!detectedKind) {
    throw new Error('Only image and video files are supported.');
  }

  const isVideo = detectedKind === 'video';
  const maxBytes = isVideo ? 25 * 1024 * 1024 : 12 * 1024 * 1024;
  if (file.size > maxBytes) {
    throw new Error(
      isVideo
        ? 'Video file is too large (maximum 25 MB).'
        : 'Image file is too large (maximum 12 MB).'
    );
  }

  const mediaType: 'image' | 'video' = isVideo ? 'video' : 'image';
  const compressedImageDataUrl = !isVideo ? await compressImageToDataUrl(file) : null;

  // 1. Direct Supabase Storage upload (`avatars` or `room-media` bucket) when configured
  if (supabase) {
    const cleanRoom = String(roomId || 'room')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 24);
    const rawExt = (file.name || '').split('.').pop()?.toLowerCase() || '';
    const ext = isVideo
      ? ['mp4', 'webm', 'mov', 'ogv'].includes(rawExt)
        ? rawExt
        : 'mp4'
      : file.type === 'image/gif'
      ? 'gif'
      : file.type === 'image/png'
      ? 'png'
      : 'jpg';
    const contentType = isVideo
      ? file.type || (ext === 'webm' ? 'video/webm' : ext === 'mov' ? 'video/quicktime' : 'video/mp4')
      : file.type === 'image/gif'
      ? 'image/gif'
      : file.type === 'image/png'
      ? 'image/png'
      : 'image/jpeg';
    const uploadBlob: Blob =
      !isVideo && compressedImageDataUrl && file.type !== 'image/gif'
        ? dataUrlToBlob(compressedImageDataUrl, contentType)
        : file;
    const storagePath = `room-media/${cleanRoom}_${Date.now()}_${Math.random()
      .toString(36)
      .substring(2, 8)}.${ext}`;

    for (const bucketName of ['avatars', 'room-media']) {
      try {
        const { error: upErr } = await supabase.storage
          .from(bucketName)
          .upload(storagePath, uploadBlob, {
            contentType,
            upsert: true,
          });
        if (!upErr) {
          const { data: pubData } = supabase.storage.from(bucketName).getPublicUrl(storagePath);
          if (pubData?.publicUrl) {
            return {
              mediaUrl: pubData.publicUrl,
              mediaType,
            };
          }
        }
      } catch (err) {
        logSupabaseWarn('upload_room_media_bucket', err, { bucketName });
      }
    }
  }

  // 2. Upload via backend `/api/rooms/upload-media` endpoint
  const dataUrl = compressedImageDataUrl || (await readFileAsDataUrl(file));
  if (!isApiRouteUnavailable('/api/rooms/upload-media')) {
    try {
      const authHeaders = await getSupabaseAuthHeaders();
      const res = await fetchWithTimeout(
        '/api/rooms/upload-media',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({
            dataUrl,
            mimeType: file.type || (isVideo ? 'video/mp4' : 'image/jpeg'),
            mediaType,
            roomId,
          }),
        },
        20_000
      );
      markApiRouteUnavailable('/api/rooms/upload-media', res.status);

      const contentTypeHeader = res.headers.get('content-type') || '';
      if (res.ok && contentTypeHeader.includes('application/json')) {
        const json = await res.json();
        if (json?.ok && json.mediaUrl) {
          return {
            mediaUrl: String(json.mediaUrl),
            mediaType: json.mediaType === 'video' ? 'video' : 'image',
          };
        }
      }
    } catch (err) {
      logSupabaseWarn('upload_room_media_api', err);
    }
  }

  return {
    mediaUrl: dataUrl,
    mediaType,
  };
}

/**
 * Fetch real Community Rooms (with Messages, Assigned Personas, and Memberships) from Supabase
 */
export async function fetchSupabaseRooms(currentUserId?: string): Promise<CommunityRoom[] | null> {
  if (!supabase) return null;
  const sb = supabase;
  try {
    const runFullRoomsQuery = (roomColumns: string) =>
      sb
        .from('community_rooms')
        .select(
          `
          ${roomColumns},
          room_messages (${ROOM_MESSAGE_COLUMNS}),
          room_assigned_personas (${ROOM_PERSONA_COLUMNS}),
          room_memberships (user_id),
          room_presence (user_id, last_seen_at)
        `
        )
        .order('created_at', { ascending: false })
        .order('created_at', { referencedTable: 'room_messages', ascending: false })
        .limit(40)
        .limit(40, { referencedTable: 'room_messages' })
        .limit(200, { referencedTable: 'room_memberships' })
        .limit(100, { referencedTable: 'room_presence' });

    const runCoreRoomsQuery = () =>
      sb
        .from('community_rooms')
        .select(
          `
          ${COMMUNITY_ROOM_CORE_COLUMNS},
          room_messages (${ROOM_MESSAGE_COLUMNS}),
          room_memberships (user_id)
        `
        )
        .order('created_at', { ascending: false })
        .order('created_at', { referencedTable: 'room_messages', ascending: false })
        .limit(40)
        .limit(40, { referencedTable: 'room_messages' })
        .limit(200, { referencedTable: 'room_memberships' });

    const runMinimalRoomsQuery = () =>
      sb
        .from('community_rooms')
        .select(
          'id, name, description, category, members_count, online_count, icon_emoji, icon_bg, creator_user_id, creator_name, creator_alias, is_custom_room, is_anonymous_only, tags, created_at'
        )
        .order('created_at', { ascending: false })
        .limit(40);

    const cachedRooms = await fetchPublicCacheJson<{ rooms?: any[] }>('/api/cache/rooms');
    let roomRows: any[] | null = Array.isArray(cachedRooms?.rooms) ? cachedRooms.rooms : null;
    let error: any = null;

    if (!roomRows) {
      const directRooms = await runSupabaseRead<any[]>('fetch_community_rooms', async () => {
        if (!isExtendedSchemaBlocked('community_rooms_extended')) {
          const fullExtended = await runFullRoomsQuery(COMMUNITY_ROOM_EXTENDED_COLUMNS);
          if (!fullExtended.error) {
            return { data: (fullExtended.data as any[] | null) ?? null, error: null };
          }
          // Only fall back on missing column / schema mismatch — never cascade 4x on timeouts or 429 pool exhaustion
          if (!isMissingColumnError(fullExtended.error)) {
            return { data: null, error: fullExtended.error };
          }
          blockExtendedSchemaTemporarily('community_rooms_extended');
        }

        const fullCore = await runFullRoomsQuery(COMMUNITY_ROOM_CORE_COLUMNS);
        if (!fullCore.error || !isMissingColumnError(fullCore.error)) {
          return { data: (fullCore.data as any[] | null) ?? null, error: fullCore.error };
        }

        const coreWithMsgs = await runCoreRoomsQuery();
        if (!coreWithMsgs.error || !isMissingColumnError(coreWithMsgs.error)) {
          return { data: (coreWithMsgs.data as any[] | null) ?? null, error: coreWithMsgs.error };
        }

        const minimal = await runMinimalRoomsQuery();
        return { data: (minimal.data as any[] | null) ?? null, error: minimal.error };
      });
      roomRows = directRooms.data;
      error = directRooms.error;
    }

    if (error || !roomRows) return null;

    let joinedRoomIds = new Set<string>();
    let likedRoomMsgIds = new Set<string>();
    const validUuid = currentUserId && /^[0-9a-f-]{36}$/i.test(currentUserId);
    if (validUuid) {
      const [membersRes, msgLikesRes] = await Promise.allSettled([
        sb
          .from('room_memberships')
          .select('room_id')
          .eq('user_id', currentUserId)
          .limit(300),
        sb
          .from('room_message_likes')
          .select('message_id')
          .eq('user_id', currentUserId)
          .limit(500),
      ]);
      if (membersRes.status === 'fulfilled') {
        membersRes.value.data?.forEach((r: any) => joinedRoomIds.add(r.room_id));
      }
      if (msgLikesRes.status === 'fulfilled') {
        msgLikesRes.value.data?.forEach((r: any) => likedRoomMsgIds.add(r.message_id));
      }
    }

    const nowMs = Date.now();
    const deletedRooms = readStringSet(ADMIN_DELETED_ROOMS_KEY);
    const deletedRoomMsgs = readStringSet(ADMIN_DELETED_ROOM_MSGS_KEY);
    const roomOverrides = getAdminRoomOverrides();
    const localBackupMap = getLocalRoomMessagesBackup();

    return roomRows
      .filter((row: any) => !deletedRooms.has(row.id))
      .map((row: any): CommunityRoom => {
        const rawMsgs = Array.isArray(row.room_messages) ? row.room_messages : [];
        const dbMappedMsgs: RoomMessage[] = [...rawMsgs]
          .filter((m: any) => !deletedRoomMsgs.has(m.id))
          .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
          .map((m: any) => {
            const parsedMedia = parseRoomMessageMedia(m.text, m.media_url, m.media_type);
            return {
              id: m.id,
              roomId: m.room_id,
              authorName: m.author_name,
              authorUsername: m.author_username,
              authorAvatar: m.author_avatar || undefined,
              authorCampus: m.author_campus || undefined,
              authorMaskEmoji: m.author_mask_emoji || undefined,
              authorAlias: m.author_alias || undefined,
              isAnonymous: Boolean(m.is_anonymous),
              text: parsedMedia.text,
              mediaUrl: parsedMedia.mediaUrl,
              mediaType: parsedMedia.mediaType,
              createdAt: formatRelativeTime(m.created_at),
              createdTimestamp: new Date(m.created_at).getTime() || Date.now(),
              likes: m.likes_count ?? 0,
              hasLiked: likedRoomMsgIds.has(m.id),
              reactions: m.reactions && typeof m.reactions === 'object' ? m.reactions : {},
              replyTo: m.reply_to_id
                ? {
                    id: m.reply_to_id,
                    authorName: m.reply_to_author_name || 'Student',
                    text: m.reply_to_text || '',
                  }
                : undefined,
            };
          });

        const roomBackupMsgs = Array.isArray(localBackupMap[row.id])
          ? localBackupMap[row.id].filter(
              (bm) =>
                !deletedRoomMsgs.has(bm.id) &&
                !dbMappedMsgs.some(
                  (dm) =>
                    dm.id === bm.id ||
                    (dm.text === bm.text &&
                      (dm.mediaUrl || '') === (bm.mediaUrl || '') &&
                      dm.authorName === bm.authorName &&
                      Math.abs(dm.createdTimestamp - bm.createdTimestamp) < 120000)
                )
            )
          : [];

        const mappedMsgs: RoomMessage[] = [...dbMappedMsgs, ...roomBackupMsgs].sort(
          (a, b) => a.createdTimestamp - b.createdTimestamp
        );

        const personasMap: Record<string, RoomAssignedPersona> = {};
        const rawPersonas = Array.isArray(row.room_assigned_personas)
          ? row.room_assigned_personas
          : [];
        rawPersonas.forEach((p: any) => {
          personasMap[p.user_id] = {
            userId: p.user_id,
            alias: p.alias,
            maskId: p.mask_id,
            maskEmoji: p.mask_emoji,
            isCustom: Boolean(p.is_custom),
            assignedAt: new Date(p.assigned_at).getTime() || Date.now(),
          };
        });

        const uniqueMemberIds = new Set<string>();
        if (row.creator_user_id) {
          uniqueMemberIds.add(String(row.creator_user_id));
        }
        if (Array.isArray(row.room_memberships)) {
          row.room_memberships.forEach((rm: any) => {
            if (rm?.user_id) uniqueMemberIds.add(String(rm.user_id));
          });
        }
        rawPersonas.forEach((p: any) => {
          if (p?.user_id) uniqueMemberIds.add(String(p.user_id));
        });
        rawMsgs.forEach((m: any) => {
          if (m?.author_user_id) uniqueMemberIds.add(String(m.author_user_id));
        });

        const hasMembershipsRelation = Array.isArray(row.room_memberships);
        const exactMembersCount = hasMembershipsRelation
          ? Math.max(1, uniqueMemberIds.size)
          : Math.max(1, uniqueMemberIds.size, Number(row.members_count || 0));

        const ACTIVE_PRESENCE_WINDOW_MS = 2.5 * 60 * 1000;
        const activeOnlineMap = new Map<string, number>();
        if (Array.isArray(row.room_presence)) {
          row.room_presence.forEach((rp: any) => {
            if (rp?.user_id && rp.last_seen_at) {
              const seenTs = new Date(rp.last_seen_at).getTime();
              if (
                !Number.isNaN(seenTs) &&
                nowMs - seenTs >= -30000 &&
                nowMs - seenTs < ACTIVE_PRESENCE_WINDOW_MS
              ) {
                const uid = String(rp.user_id);
                const prevTs = activeOnlineMap.get(uid) || 0;
                if (seenTs > prevTs) activeOnlineMap.set(uid, seenTs);
              }
            }
          });
        }
        const activeMembers = Array.from(activeOnlineMap.entries())
          .sort((a, b) => b[1] - a[1])
          .map(([uid, seenTs]) => {
            const p = personasMap[uid];
            return {
              userId: uid,
              alias: p?.alias || 'Masked Student',
              maskId: p?.maskId || 'masked-student',
              maskEmoji: p?.maskEmoji,
              lastSeenAt: seenTs,
            };
          });
        const exactOnlineCount = activeMembers.length;

        const isUserJoined =
          joinedRoomIds.has(row.id) ||
          Boolean(
            currentUserId &&
              (row.creator_user_id === currentUserId || Boolean(personasMap[currentUserId]))
          );

        const normNameKey = row.name ? `name:${String(row.name).trim().toLowerCase()}` : '';
        const rOverride = {
          ...(normNameKey ? roomOverrides[normNameKey] || {} : {}),
          ...(roomOverrides[row.id] || {}),
        };

        const dbHasUploadedImg =
          typeof row.icon_emoji === 'string' &&
          (row.icon_emoji.startsWith('img:') ||
            row.icon_emoji.startsWith('data:image/') ||
            row.icon_emoji.startsWith('http://') ||
            row.icon_emoji.startsWith('https://'));
        const overrideHasUploadedImg =
          typeof rOverride.iconEmoji === 'string' &&
          (rOverride.iconEmoji.startsWith('img:') ||
            rOverride.iconEmoji.startsWith('data:image/') ||
            rOverride.iconEmoji.startsWith('http://') ||
            rOverride.iconEmoji.startsWith('https://'));

        const resolvedIconEmoji =
          dbHasUploadedImg && !overrideHasUploadedImg
            ? row.icon_emoji
            : rOverride.iconEmoji ?? (row.icon_emoji || '💬');

        return {
          id: row.id,
          name: rOverride.name ?? row.name,
          description: rOverride.description ?? row.description,
          category: rOverride.category ?? (row.category || 'Campus'),
          membersCount: exactMembersCount,
          onlineCount: exactOnlineCount,
          activeMembers,
          isJoined: isUserJoined,
          iconEmoji: resolvedIconEmoji,
          iconBg: rOverride.iconBg ?? (row.icon_bg || '#5420F5'),
          messages: mappedMsgs,
          creatorUserId: row.creator_user_id || undefined,
          creatorName: row.creator_name || undefined,
          creatorAlias: row.creator_alias || undefined,
          isCustomRoom: Boolean(row.is_custom_room),
          isAnonymousOnly:
            rOverride.isAnonymousOnly !== undefined
              ? rOverride.isAnonymousOnly
              : Boolean(row.is_anonymous_only),
          isLocked: rOverride.isLocked !== undefined ? rOverride.isLocked : Boolean(row.is_locked),
          isFeatured:
            rOverride.isFeatured !== undefined ? rOverride.isFeatured : Boolean(row.is_featured),
          tags: Array.isArray(row.tags) ? row.tags : [],
          createdAt: formatRelativeTime(row.created_at),
          createdTimestamp: new Date(row.created_at).getTime() || Date.now(),
          assignedPersonas: personasMap,
        };
      });
  } catch (err) {
    logSupabaseWarn('fetch_community_rooms', err);
    return null;
  }
}

/**
 * Fetch real Anonymous Messages & 1-on-1 Convo Replies from Supabase
 */
export async function fetchSupabaseMessages(currentUserId?: string): Promise<AnonymousMessage[] | null> {
  if (!supabase) return null;
  const sb = supabase;
  try {
    const senderToken = getOrCreateAnonymousSenderToken();
    const resultsMap = new Map<string, AnonymousMessage>();
    const deletedAnonMsgs = readStringSet(ADMIN_DELETED_ANON_MSGS_KEY);

    const validUuid = currentUserId && /^[0-9a-f-]{36}$/i.test(currentUserId);
    if (validUuid) {
      const { data: inboxRows } = await runSupabaseRead('fetch_anon_inbox', async () =>
        sb
          .from('anonymous_messages')
          .select(
            'id, recipient_user_id, recipient_username, text, is_read, read_at, is_answered, is_reported, report_reason, likes_count, replies_count, reactions, created_at, message_comments (id, message_id, author_name, author_role, author_avatar, is_anonymous, text, likes_count, created_at)'
          )
          .or(`recipient_user_id.eq.${currentUserId},sender_user_id.eq.${currentUserId}`)
          .order('created_at', { ascending: false })
          .order('created_at', { referencedTable: 'message_comments', ascending: true })
          .limit(120)
          .limit(50, { referencedTable: 'message_comments' })
      );

      if (Array.isArray(inboxRows)) {
        inboxRows.forEach((row: any) => {
          if (deletedAnonMsgs.has(row.id)) return;
          const rawComments = Array.isArray(row.message_comments) ? row.message_comments : [];
          resultsMap.set(row.id, {
            id: row.id,
            recipientUsername: row.recipient_username,
            text: row.text,
            createdAt: formatRelativeTime(row.created_at),
            createdTimestamp: new Date(row.created_at).getTime() || Date.now(),
            isRead: Boolean(row.is_read),
            readAt: row.read_at ? formatRelativeTime(row.read_at) : undefined,
            isAnswered: Boolean(row.is_answered),
            isReported: Boolean(row.is_reported),
            reportReason: row.report_reason || undefined,
            likes: row.likes_count ?? 0,
            repliesCount: row.replies_count ?? rawComments.length,
            reactions: row.reactions && typeof row.reactions === 'object' ? row.reactions : {},
            comments: [...rawComments]
              .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
              .map((c: any) => {
                const parsedMedia = parseRoomMessageMedia(c.text);
                return {
                  id: c.id,
                  messageId: c.message_id,
                  authorName: c.author_name,
                  authorRole: c.author_role,
                  authorAvatar: c.author_avatar || undefined,
                  isAnonymous: Boolean(c.is_anonymous),
                  text: parsedMedia.text,
                  mediaUrl: parsedMedia.mediaUrl,
                  mediaType: parsedMedia.mediaType,
                  createdAt: formatRelativeTime(c.created_at),
                  createdTimestamp: new Date(c.created_at).getTime() || Date.now(),
                  likes: c.likes_count ?? 0,
                };
              }),
          });
        });
      }
    }

    const { data: senderRows } = await supabase.rpc('get_sender_convo_threads', {
      p_sender_token: senderToken,
    });

    if (Array.isArray(senderRows)) {
      senderRows.forEach((row: any) => {
        if (resultsMap.has(row.id) || deletedAnonMsgs.has(row.id)) return;
        const rawComments = Array.isArray(row.comments) ? row.comments : [];
        resultsMap.set(row.id, {
          id: row.id,
          recipientUsername: row.recipient_username,
          text: row.text,
          createdAt: formatRelativeTime(row.created_at),
          createdTimestamp: new Date(row.created_at).getTime() || Date.now(),
          isRead: Boolean(row.is_read),
          readAt: row.read_at ? formatRelativeTime(row.read_at) : undefined,
          isAnswered: Boolean(row.is_answered),
          likes: row.likes_count ?? 0,
          repliesCount: row.replies_count ?? rawComments.length,
          reactions: row.reactions && typeof row.reactions === 'object' ? row.reactions : {},
          comments: rawComments.map((c: any) => {
            const parsedMedia = parseRoomMessageMedia(c.text);
            return {
              id: c.id,
              messageId: c.message_id,
              authorName: c.author_name,
              authorRole: c.author_role,
              authorAvatar: c.author_avatar || undefined,
              isAnonymous: Boolean(c.is_anonymous),
              text: parsedMedia.text,
              mediaUrl: parsedMedia.mediaUrl,
              mediaType: parsedMedia.mediaType,
              createdAt: formatRelativeTime(c.created_at),
              createdTimestamp: new Date(c.created_at).getTime() || Date.now(),
              likes: c.likes_count ?? 0,
            };
          }),
        });
      });
    }

    return Array.from(resultsMap.values()).sort(
      (a, b) => b.createdTimestamp - a.createdTimestamp
    );
  } catch (err) {
    logSupabaseWarn('fetch_anon_messages', err);
    return null;
  }
}

/**
 * Fetch real Story Answers from Supabase
 */
export async function fetchSupabaseAnswers(): Promise<Record<string, MessageAnswer> | null> {
  if (!supabase) return null;
  const sb = supabase;
  try {
    const cachedAnswers = await fetchPublicCacheJson<{ answers?: any[] }>('/api/cache/answers');
    let data: any[] | null = Array.isArray(cachedAnswers?.answers) ? cachedAnswers.answers : null;
    let error: any = null;

    if (!data) {
      const directRes = await runSupabaseRead('fetch_message_answers', async () =>
        sb
          .from('message_answers')
          .select(MESSAGE_ANSWER_COLUMNS)
          .order('created_at', { ascending: false })
          .limit(250)
      );
      data = directRes.data as any[] | null;
      error = directRes.error;
    }

    if (error || !data) return null;

    const deletedAnswers = readStringSet(ADMIN_DELETED_ANSWERS_KEY);
    const map: Record<string, MessageAnswer> = {};
    data.forEach((row: any) => {
      if (deletedAnswers.has(row.message_id) || deletedAnswers.has(row.id)) return;
      map[row.message_id] = {
        id: row.id,
        messageId: row.message_id,
        questionText: row.question_text,
        answerText: row.answer_text,
        createdAt: formatRelativeTime(row.created_at),
        isPublic: Boolean(row.is_public),
        isDraft: Boolean(row.is_draft),
        likes: row.likes_count ?? 0,
        authorDisplayName: row.author_display_name,
        authorUsername: row.author_username,
      };
    });
    return map;
  } catch (err) {
    logSupabaseWarn('fetch_message_answers', err);
    return null;
  }
}

/**
 * Fetch real Registered Student Profiles / Creators from Supabase
 */
export interface FollowEdge {
  followerId: string;
  followerUsername: string;
  followingId: string;
  followingUsername: string;
  createdAt: number;
}

const LOCAL_FOLLOW_EDGES_KEY = 'bopoi_follow_edges';
const LOCAL_UNFOLLOW_TOMBSTONES_KEY = 'bopoi_unfollow_tombstones';

export function getLocalFollowEdges(): FollowEdge[] {
  try {
    if (typeof window === 'undefined') return [];
    const raw = localStorage.getItem(LOCAL_FOLLOW_EDGES_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (err) {
    logSupabaseWarn('get_local_follow_edges', err);
    return [];
  }
}

export function saveLocalFollowEdges(edges: FollowEdge[]): void {
  try {
    if (typeof window === 'undefined') return;
    localStorage.setItem(LOCAL_FOLLOW_EDGES_KEY, JSON.stringify(edges));
  } catch (err) {
    logSupabaseWarn('save_local_follow_edges', err);
  }
}

export function getLocalUnfollowTombstones(): Set<string> {
  return readStringSet(LOCAL_UNFOLLOW_TOMBSTONES_KEY);
}

export function markLocalFollowEdge(edge: FollowEdge, isFollowing: boolean): FollowEdge[] {
  const fUser = edge.followerUsername.toLowerCase();
  const tUser = edge.followingUsername.toLowerCase();
  const pairKeyUser = `${fUser}->${tUser}`;
  const pairKeyId = `${edge.followerId}->${edge.followingId}`;

  if (isFollowing) {
    removeFromStringSet(LOCAL_UNFOLLOW_TOMBSTONES_KEY, [pairKeyUser, pairKeyId]);
  } else {
    addToStringSet(LOCAL_UNFOLLOW_TOMBSTONES_KEY, [pairKeyUser, pairKeyId]);
  }

  const current = getLocalFollowEdges().filter(
    (e) =>
      !(
        (e.followerUsername.toLowerCase() === fUser &&
          e.followingUsername.toLowerCase() === tUser) ||
        (e.followerId === edge.followerId && e.followingId === edge.followingId)
      )
  );
  const next = isFollowing ? [edge, ...current] : current;
  saveLocalFollowEdges(next);
  return next;
}

export async function fetchSupabaseProfiles(
  currentUserId?: string,
  currentUsername?: string
): Promise<{
  profiles: UserProfile[];
  creators: CreatorProfile[];
  followEdges: FollowEdge[];
} | null> {
  if (!supabase) return null;
  const sb = supabase;
  try {
    const runProfilesQuery = (columns: string) =>
      sb
        .from('profiles')
        .select(columns)
        .order('followers_count', { ascending: false })
        .limit(1000);

    const cachedProfilesRes = await fetchPublicCacheJson<{
      profiles?: any[];
      follows?: any[];
    }>('/api/cache/profiles');

    let rows: any[] | null = Array.isArray(cachedProfilesRes?.profiles)
      ? cachedProfilesRes.profiles
      : null;
    let error: any = null;

    if (!rows) {
      const directProfiles = await runSupabaseRead('fetch_profiles', async () => {
        if (isExtendedSchemaBlocked('profiles_extended')) {
          return runProfilesQuery(PUBLIC_PROFILE_CORE_COLUMNS);
        }
        const res = await runProfilesQuery(PUBLIC_PROFILE_EXTENDED_COLUMNS);
        if (res.error && isMissingColumnError(res.error)) {
          blockExtendedSchemaTemporarily('profiles_extended');
          return runProfilesQuery(PUBLIC_PROFILE_CORE_COLUMNS);
        }
        return res;
      });
      rows = directProfiles.data as any[] | null;
      error = directProfiles.error;
    }

    if (error || !rows) return null;

    const deletedUsers = readStringSet(ADMIN_DELETED_USERS_KEY);
    const userOverrides = getAdminUserOverrides();
    const adminCreated = getAdminCreatedUsers();

    const applyOverride = (base: UserProfile): UserProfile => {
      const ovRaw =
        userOverrides[base.id] ||
        (base.username ? userOverrides[base.username.toLowerCase()] : undefined) ||
        {};
      const ov = stripSensitiveUserOverrideFields(ovRaw);
      return {
        ...base,
        ...ov,
      };
    };

    const dbProfilesRaw: UserProfile[] = rows
      .filter(
        (r: any) =>
          Boolean(r?.id) &&
          !deletedUsers.has(r.id) &&
          !(r.username && deletedUsers.has(String(r.username).toLowerCase()))
      )
      .map((r: any) => {
        const safeUsername = String(r.username || '').trim() || `user_${String(r.id).slice(0, 6)}`;
        const base: UserProfile = {
          id: r.id,
          username: safeUsername,
          displayName: String(r.display_name || safeUsername),
          email: r.id === currentUserId ? r.email || '' : '',
          avatarUrl:
            r.avatar_url ||
            'char:v1|female|caramel|box-braids|#14111D|hoodie|#5420F5|none|confident|violet-glow|0',
          bio: r.bio || '',
          linkActive: r.link_active ?? true,
          followersCount: r.followers_count ?? 0,
          followingCount: r.following_count ?? 0,
          campus: r.campus || 'Chrisland University',
          customPrompt: r.custom_prompt || "There's something you've been wanting to ask...",
          role: r.role || (r.is_admin ? 'admin' : r.is_creator ? 'creator' : 'student'),
          isAdmin: Boolean(r.is_admin || r.role === 'admin'),
          isVerified: Boolean(
            r.is_verified !== undefined && r.is_verified !== null ? r.is_verified : r.is_creator
          ),
          isCreator: Boolean(r.is_creator ?? r.is_verified),
          isSuspended: Boolean(r.is_suspended),
          suspensionReason: r.suspension_reason || undefined,
          onboardingCompleted: Boolean(r.onboarding_completed ?? true),
          createdAt: formatRelativeTime(r.created_at),
        };
        return applyOverride(base);
      });

    const existingUsernames = new Set(dbProfilesRaw.map((p) => (p.username || '').toLowerCase()));
    const extraAdminUsers = adminCreated
      .filter(
        (u) =>
          Boolean(u?.username) &&
          !deletedUsers.has(u.id) &&
          !deletedUsers.has((u.username || '').toLowerCase()) &&
          !existingUsernames.has((u.username || '').toLowerCase())
      )
      .map(applyOverride);

    const initialProfiles = [...dbProfilesRaw, ...extraAdminUsers];
    const idToUsername = new Map<string, string>();
    initialProfiles.forEach((p) => {
      if (p.id && p.username) {
        idToUsername.set(p.id, p.username);
      }
    });

    // Reuse cached public follow edges from Upstash Redis when available
    let followRows: any[] | null = Array.isArray(cachedProfilesRes?.follows)
      ? cachedProfilesRes.follows
      : null;
    if (!followRows) {
      try {
        const res = await supabase
          .from('user_follows')
          .select('follower_id, following_id, created_at')
          .limit(1000);
        followRows = Array.isArray(res.data) ? res.data : null;
      } catch (followErr) {
        logSupabaseWarn('fetch_user_follows_fallback', followErr);
        followRows = null;
      }
    }

    const tombstones = getLocalUnfollowTombstones();
    const localEdges = getLocalFollowEdges();
    const mergedMap = new Map<string, FollowEdge>();
    const existingUsernameSet = new Set(
      initialProfiles.map((p) => p.username.toLowerCase())
    );

    if (followRows) {
      followRows.forEach((r: any) => {
        const fId = String(r.follower_id || '');
        const tId = String(r.following_id || '');
        if (!fId || !tId || fId === tId) return;
        const fUser = idToUsername.get(fId);
        const tUser = idToUsername.get(tId);
        if (!fUser || !tUser) return;
        if (fUser.toLowerCase() === tUser.toLowerCase()) return;
        const keyUser = `${fUser.toLowerCase()}->${tUser.toLowerCase()}`;
        const keyId = `${fId}->${tId}`;
        if (tombstones.has(keyUser) || tombstones.has(keyId)) return;
        mergedMap.set(keyUser, {
          followerId: fId,
          followerUsername: fUser,
          followingId: tId,
          followingUsername: tUser,
          createdAt: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
        });
      });
    }

    const nowMs = Date.now();
    localEdges.forEach((edge) => {
      const fLower = (edge.followerUsername || '').toLowerCase();
      const tLower = (edge.followingUsername || '').toLowerCase();
      if (!fLower || !tLower || fLower === tLower) return;
      if (!existingUsernameSet.has(fLower) || !existingUsernameSet.has(tLower)) return;
      // When Supabase followRows succeeded, only keep very recent in-flight optimistic edges
      if (followRows && nowMs - (edge.createdAt || 0) > 8000) return;
      const keyUser = `${fLower}->${tLower}`;
      const keyId = `${edge.followerId}->${edge.followingId}`;
      if (tombstones.has(keyUser) || tombstones.has(keyId)) return;
      if (!mergedMap.has(keyUser)) {
        mergedMap.set(keyUser, edge);
      }
    });

    const followEdges = Array.from(mergedMap.values());
    saveLocalFollowEdges(followEdges);

    const normCurrUser = (currentUsername || '').toLowerCase();
    const myFollowingTargetKeys = new Set<string>();
    const followerEdgeCounts = new Map<string, number>();
    const followingEdgeCounts = new Map<string, number>();

    followEdges.forEach((e) => {
      const fUser = e.followerUsername.toLowerCase();
      const tUser = e.followingUsername.toLowerCase();
      followerEdgeCounts.set(tUser, (followerEdgeCounts.get(tUser) || 0) + 1);
      if (e.followingId) {
        followerEdgeCounts.set(e.followingId, (followerEdgeCounts.get(e.followingId) || 0) + 1);
      }
      followingEdgeCounts.set(fUser, (followingEdgeCounts.get(fUser) || 0) + 1);
      if (e.followerId) {
        followingEdgeCounts.set(e.followerId, (followingEdgeCounts.get(e.followerId) || 0) + 1);
      }
      if (
        (currentUserId && e.followerId === currentUserId) ||
        (normCurrUser && fUser === normCurrUser)
      ) {
        myFollowingTargetKeys.add(tUser);
        if (e.followingId) myFollowingTargetKeys.add(e.followingId);
      }
    });

    const profiles: UserProfile[] = initialProfiles.map((p) => {
      const uLower = (p.username || '').toLowerCase();
      const edgeFollowers = Math.max(
        followerEdgeCounts.get(uLower) || 0,
        followerEdgeCounts.get(p.id) || 0
      );
      const edgeFollowing = Math.max(
        followingEdgeCounts.get(uLower) || 0,
        followingEdgeCounts.get(p.id) || 0
      );

      return {
        ...p,
        followersCount: edgeFollowers,
        followingCount: edgeFollowing,
      };
    });

    const rawCreators: CreatorProfile[] = profiles
      .filter(
        (p) =>
          p.id !== currentUserId &&
          (!normCurrUser || p.username.toLowerCase() !== normCurrUser) &&
          !p.isSuspended
      )
      .map((p) => {
        const isFollowing =
          myFollowingTargetKeys.has(p.id) ||
          myFollowingTargetKeys.has(p.username.toLowerCase());
        return {
          id: p.id,
          name: p.displayName,
          username: p.username,
          avatarUrl: p.avatarUrl,
          campus: p.campus || 'Chrisland University',
          bio: p.bio || '',
          followersCount: p.followersCount ?? 0,
          followingCount: p.followingCount ?? 0,
          isFollowing,
          isVerified: Boolean(p.isVerified || p.isCreator),
          isAdmin: Boolean(p.isAdmin || p.role === 'admin'),
        };
      });

    // Apply 2-hop Adamic-Adar triadic closure + reciprocal follow boost to unfollowed recommendations
    const myCampus =
      profiles.find(
        (p) =>
          (currentUserId && p.id === currentUserId) ||
          (normCurrUser && p.username.toLowerCase() === normCurrUser)
      )?.campus || 'Chrisland University';

    const pymkScored = computeLocalAdamicAdarRecommendations(
      currentUserId || '',
      currentUsername || '',
      myCampus,
      followEdges,
      rawCreators
    );
    const pymkRankMap = new Map<string, number>();
    pymkScored.forEach((item, idx) => {
      pymkRankMap.set(item.username.toLowerCase(), pymkScored.length - idx);
    });

    const creators: CreatorProfile[] = [...rawCreators].sort((a, b) => {
      const scoreA = pymkRankMap.get(a.username.toLowerCase()) ?? 0;
      const scoreB = pymkRankMap.get(b.username.toLowerCase()) ?? 0;
      if (scoreB !== scoreA) return scoreB - scoreA;
      return (b.followersCount ?? 0) - (a.followersCount ?? 0);
    });

    return { profiles, creators, followEdges };
  } catch (err) {
    logSupabaseWarn('fetch_profiles', err);
    return null;
  }
}

/**
 * Fetch real Notifications for the logged-in user from Supabase
 */
export async function fetchSupabaseNotifications(currentUserId?: string): Promise<AppNotification[] | null> {
  if (!supabase || !currentUserId || !/^[0-9a-f-]{36}$/i.test(currentUserId)) return null;
  const sb = supabase;
  try {
    const { data, error } = await runSupabaseRead('fetch_notifications', async () =>
      sb
        .from('notifications')
        .select(NOTIFICATION_COLUMNS)
        .eq('recipient_user_id', currentUserId)
        .order('created_at', { ascending: false })
        .limit(40)
    );

    if (error || !data) return null;

    return data.map((n: any): AppNotification => ({
      id: n.id,
      type: n.type,
      title: n.title,
      body: n.body,
      createdAt: formatRelativeTime(n.created_at),
      createdTimestamp: new Date(n.created_at).getTime() || Date.now(),
      isRead: Boolean(n.is_read),
      targetView: (n.target_view || 'home') as ActiveAppView,
      targetId: n.target_id || undefined,
      actorName: n.actor_name || undefined,
      actorUsername: n.actor_username || undefined,
      actorAvatar: n.actor_avatar || undefined,
      isAnonymous: Boolean(n.is_anonymous),
    }));
  } catch (err) {
    logSupabaseWarn('fetch_notifications', err);
    return null;
  }
}

/**
 * Fetch real-time Admin Console data (Moderation Reports, Campus Announcements, Audit Logs, Platform Settings, All Anon Messages)
 */
export async function fetchSupabaseAdminData(
  isAdmin: boolean = false,
  options?: { includeAdminTables?: boolean }
): Promise<{
  reports: ModerationReport[];
  announcements: CampusAnnouncement[];
  auditLogs: AdminAuditLog[];
  platformSettings: PlatformSettings | null;
  allAnonMessages: AnonymousMessage[];
} | null> {
  if (!supabase) return null;
  const sb = supabase;
  try {
    const loadFullAdminTables = Boolean(isAdmin && options?.includeAdminTables);
    const emptyRes = Promise.resolve({ data: [] as any[], error: null as any });

    const fetchReportsAdmin = async () => {
      if (isExtendedSchemaBlocked('moderation_reports_extended')) {
        return sb
          .from('moderation_reports')
          .select(MODERATION_REPORT_CORE_COLUMNS)
          .order('created_at', { ascending: false })
          .limit(100);
      }
      const extRes = await sb
        .from('moderation_reports')
        .select(MODERATION_REPORT_EXTENDED_COLUMNS)
        .order('created_at', { ascending: false })
        .limit(100);
      if (extRes.error && isMissingColumnError(extRes.error)) {
        blockExtendedSchemaTemporarily('moderation_reports_extended');
        return sb
          .from('moderation_reports')
          .select(MODERATION_REPORT_CORE_COLUMNS)
          .order('created_at', { ascending: false })
          .limit(100);
      }
      return extRes;
    };

    const [reportsRes, annRes, logsRes, settingsRes, anonMsgsRes] = await Promise.all([
      loadFullAdminTables ? fetchReportsAdmin() : emptyRes,
      sb
        .from('campus_announcements')
        .select(CAMPUS_ANNOUNCEMENT_COLUMNS)
        .order('created_at', { ascending: false })
        .limit(50),
      loadFullAdminTables
        ? sb
            .from('admin_audit_logs')
            .select(ADMIN_AUDIT_LOG_COLUMNS)
            .order('created_at', { ascending: false })
            .limit(100)
        : emptyRes,
      sb
        .from('platform_settings')
        .select(PLATFORM_SETTINGS_COLUMNS)
        .eq('id', 'global')
        .maybeSingle(),
      loadFullAdminTables
        ? sb
            .from('anonymous_messages')
            .select(
              'id, recipient_user_id, recipient_username, text, is_read, read_at, is_answered, is_reported, report_reason, likes_count, replies_count, reactions, created_at, message_comments (id, message_id, author_name, author_role, author_avatar, is_anonymous, text, likes_count, created_at)'
            )
            .order('created_at', { ascending: false })
            .order('created_at', { referencedTable: 'message_comments', ascending: true })
            .limit(100)
            .limit(30, { referencedTable: 'message_comments' })
        : emptyRes,
    ]);

    const supabaseReports: ModerationReport[] = (reportsRes.data || []).map((r: any) => {
      const parsed = parseReportCaseEnvelope(r.admin_notes);
      return {
        id: r.id,
        reporterUserId: r.reporter_user_id || undefined,
        reporterUsername: r.reporter_username || undefined,
        targetType: r.target_type || 'social_post',
        targetId: r.target_id || '',
        targetPreview: parsed.targetPreview,
        reason: r.reason || '',
        status: (r.status || 'pending') as 'pending' | 'resolved' | 'dismissed',
        adminNotes: parsed.adminNotes,
        ticketMessages: parsed.ticketMessages,
        reporterLastReadAt: parsed.reporterLastReadAt,
        moderatorLastReadAt: parsed.moderatorLastReadAt,
        createdAt: formatRelativeTime(r.created_at),
        createdTimestamp: new Date(r.created_at).getTime() || Date.now(),
        resolvedAt: r.resolved_at ? formatRelativeTime(r.resolved_at) : undefined,
      };
    });

    let serverReports: ModerationReport[] = [];
    if (
      loadFullAdminTables &&
      (reportsRes.error || supabaseReports.length === 0) &&
      typeof fetch !== 'undefined' &&
      !isApiRouteUnavailable('/api/reports')
    ) {
      try {
        const authHeaders = await getSupabaseAuthHeaders();
        const resp = await fetchWithTimeout(
          '/api/reports?isAdmin=true',
          { headers: authHeaders },
          8_000
        );
        markApiRouteUnavailable('/api/reports', resp.status);
        if (resp.ok) {
          const json = await resp.json();
          if (Array.isArray(json?.reports)) serverReports = json.reports;
        }
      } catch (err) {
        logSupabaseWarn('fetch_admin_reports_api', err);
      }
    }

    const reports = mergeModerationReports(supabaseReports, serverReports);

    const announcements: CampusAnnouncement[] = (annRes.data || []).map((a: any) => ({
      id: a.id,
      title: a.title,
      body: a.body,
      campus: a.campus || 'All Campuses',
      badgeLabel: a.badge_label || 'Campus Broadcast',
      severity: (a.severity || 'info') as 'info' | 'celebration' | 'urgent',
      actionView: (a.action_view || 'home') as ActiveAppView,
      isActive: Boolean(a.is_active ?? true),
      createdByUsername: a.created_by_username || 'admin',
      createdAt: formatRelativeTime(a.created_at),
      createdTimestamp: new Date(a.created_at).getTime() || Date.now(),
    }));

    const auditLogs: AdminAuditLog[] = (logsRes.data || []).map((l: any) => ({
      id: l.id,
      adminUsername: l.admin_username || 'admin',
      actionType: l.action_type || 'admin_action',
      targetType: l.target_type || 'system',
      targetId: l.target_id || '',
      summary: l.summary || '',
      createdAt: formatRelativeTime(l.created_at),
      createdTimestamp: new Date(l.created_at).getTime() || Date.now(),
    }));

    const platformSettings: PlatformSettings | null = settingsRes.data
      ? {
          globalBlockedWords: Array.isArray(settingsRes.data.global_blocked_words)
            ? settingsRes.data.global_blocked_words
            : ['scam', 'phishing', 'doxx'],
          allowAnonymousConfessions: Boolean(settingsRes.data.allow_anonymous_confessions ?? true),
          allowNewRooms: Boolean(settingsRes.data.allow_new_rooms ?? true),
          maintenanceMode: Boolean(settingsRes.data.maintenance_mode ?? false),
          updatedAt: formatRelativeTime(settingsRes.data.updated_at),
        }
      : null;

    const allAnonMessages: AnonymousMessage[] = (anonMsgsRes.data || []).map((row: any) => {
      const rawComments = Array.isArray(row.message_comments) ? row.message_comments : [];
      return {
        id: row.id,
        recipientUsername: row.recipient_username,
        text: row.text,
        createdAt: formatRelativeTime(row.created_at),
        createdTimestamp: new Date(row.created_at).getTime() || Date.now(),
        isRead: Boolean(row.is_read),
        readAt: row.read_at ? formatRelativeTime(row.read_at) : undefined,
        isAnswered: Boolean(row.is_answered),
        isReported: Boolean(row.is_reported),
        reportReason: row.report_reason || undefined,
        likes: row.likes_count ?? 0,
        repliesCount: row.replies_count ?? rawComments.length,
        reactions: row.reactions && typeof row.reactions === 'object' ? row.reactions : {},
        comments: [...rawComments]
          .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
          .map((c: any) => {
            const parsedMedia = parseRoomMessageMedia(c.text);
            return {
              id: c.id,
              messageId: c.message_id,
              authorName: c.author_name,
              authorRole: c.author_role,
              authorAvatar: c.author_avatar || undefined,
              isAnonymous: Boolean(c.is_anonymous),
              text: parsedMedia.text,
              mediaUrl: parsedMedia.mediaUrl,
              mediaType: parsedMedia.mediaType,
              createdAt: formatRelativeTime(c.created_at),
              createdTimestamp: new Date(c.created_at).getTime() || Date.now(),
              likes: c.likes_count ?? 0,
            };
          }),
      };
    });

    return {
      reports,
      announcements,
      auditLogs,
      platformSettings,
      allAnonMessages,
    };
  } catch (err) {
    logSupabaseWarn('fetch_admin_data', err);
    return null;
  }
}

/**
 * Fetch the signed-in user's own Moderation Reports & Support Tickets from Supabase + Server Store
 */
export async function fetchUserModerationReports(
  userId?: string,
  username?: string
): Promise<ModerationReport[]> {
  let supabaseReports: ModerationReport[] = [];
  let supabaseQueryOk = false;
  if (supabase && (userId || username)) {
    const sb = supabase;
    try {
      const runReportsQuery = (columns: string) => {
        let query = sb
          .from('moderation_reports')
          .select(columns)
          .order('created_at', { ascending: false })
          .limit(80);

        if (userId && /^[0-9a-f-]{36}$/i.test(userId)) {
          query = query.eq('reporter_user_id', userId);
        } else if (username) {
          query = query.ilike('reporter_username', username);
        }
        return query;
      };

      const { data, error } = await runSupabaseRead('fetch_user_reports', async () => {
        if (isExtendedSchemaBlocked('moderation_reports_extended')) {
          return runReportsQuery(MODERATION_REPORT_CORE_COLUMNS);
        }
        const res = await runReportsQuery(MODERATION_REPORT_EXTENDED_COLUMNS);
        if (res.error && isMissingColumnError(res.error)) {
          blockExtendedSchemaTemporarily('moderation_reports_extended');
          return runReportsQuery(MODERATION_REPORT_CORE_COLUMNS);
        }
        return res;
      });

      if (!error) {
        supabaseQueryOk = true;
      }
      if (Array.isArray(data)) {
        supabaseReports = data.map((r: any) => {
          const parsed = parseReportCaseEnvelope(r.admin_notes);
          return {
            id: r.id,
            reporterUserId: r.reporter_user_id || undefined,
            reporterUsername: r.reporter_username || undefined,
            targetType: r.target_type || 'social_post',
            targetId: r.target_id || '',
            targetPreview: parsed.targetPreview,
            reason: r.reason || '',
            status: (r.status || 'pending') as 'pending' | 'resolved' | 'dismissed',
            adminNotes: parsed.adminNotes,
            ticketMessages: parsed.ticketMessages,
            reporterLastReadAt: parsed.reporterLastReadAt,
            moderatorLastReadAt: parsed.moderatorLastReadAt,
            createdAt: formatRelativeTime(r.created_at),
            createdTimestamp: new Date(r.created_at).getTime() || Date.now(),
            resolvedAt: r.resolved_at ? formatRelativeTime(r.resolved_at) : undefined,
          };
        });
      }
    } catch (err) {
      logSupabaseWarn('fetch_user_reports', err);
    }
  }

  let serverReports: ModerationReport[] = [];
  if (
    !supabaseQueryOk &&
    typeof fetch !== 'undefined' &&
    (userId || username) &&
    !isApiRouteUnavailable('/api/reports')
  ) {
    try {
      const qs = new URLSearchParams();
      if (userId) qs.set('userId', userId);
      if (username) qs.set('username', username);
      const authHeaders = await getSupabaseAuthHeaders();
      const resp = await fetchWithTimeout(
        `/api/reports?${qs.toString()}`,
        { headers: authHeaders },
        8_000
      );
      markApiRouteUnavailable('/api/reports', resp.status);
      if (resp.ok) {
        const json = await resp.json();
        if (Array.isArray(json?.reports)) {
          serverReports = json.reports;
        }
      }
    } catch (err) {
      logSupabaseWarn('fetch_user_reports_api', err);
    }
  }

  return mergeModerationReports(supabaseReports, serverReports);
}

let activeRealtimeChannel: RealtimeChannel | null = null;

/**
 * Subscribes to live Supabase Postgres Changes across all 27 Bopoi tables
 * and invokes onChange callback immediately when any table updates,
 * with automatic exponential-backoff reconnection on channel drops.
 */
export function subscribeToSupabaseRealtime(
  currentUserId: string | undefined,
  onTableEvent: (table: string, payload: any) => void,
  onReconnected?: () => void
): () => void {
  if (!supabase) return () => {};

  const watchedTables = [
    'profiles',
    'user_safety_settings',
    'user_follows',
    'social_posts',
    'poll_options',
    'poll_votes',
    'post_likes',
    'post_bookmarks',
    'post_comments',
    'post_comment_likes',
    'anonymous_messages',
    'message_comments',
    'message_answers',
    'message_answer_likes',
    'community_rooms',
    'room_memberships',
    'room_assigned_personas',
    'room_messages',
    'room_message_likes',
    'room_message_reactions',
    'room_presence',
    'moderation_reports',
    'push_subscriptions',
    'platform_settings',
    'campus_announcements',
    'admin_audit_logs',
  ];

  let disposed = false;
  let retryAttempt = 0;
  let hasEverSubscribed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    if (disposed || !supabase) return;

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    const previousChannel = activeRealtimeChannel;
    activeRealtimeChannel = null;
    if (previousChannel) {
      try {
        supabase.removeChannel(previousChannel);
      } catch (err) {
        logSupabaseWarn('realtime_remove_previous_channel', err);
      }
    }

    const channel = supabase.channel('bopoi_live_postgres_changes');

    watchedTables.forEach((tbl) => {
      channel.on(
        'postgres_changes',
        { event: '*', schema: 'public', table: tbl },
        (payload) => onTableEvent(tbl, payload)
      );
    });

    if (currentUserId && /^[0-9a-f-]{36}$/i.test(currentUserId)) {
      channel.on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'notifications',
          filter: `recipient_user_id=eq.${currentUserId}`,
        },
        (payload) => onTableEvent('notifications', payload)
      );
    }

    activeRealtimeChannel = channel;

    channel.subscribe((status) => {
      // Ignore lifecycle events from stale/replaced channels so removeChannel() cannot loop
      if (disposed || activeRealtimeChannel !== channel) return;

      if (status === 'SUBSCRIBED') {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        const wasReconnect = hasEverSubscribed;
        hasEverSubscribed = true;
        retryAttempt = 0;
        if (wasReconnect) {
          onReconnected?.();
        }
      } else if (
        status === 'CHANNEL_ERROR' ||
        status === 'TIMED_OUT' ||
        status === 'CLOSED'
      ) {
        if (reconnectTimer) return;
        const baseDelay = Math.min(30000, 2800 * Math.pow(1.6, retryAttempt));
        const jitter = Math.floor(Math.random() * 600);
        retryAttempt = Math.min(retryAttempt + 1, 8);
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (!disposed && activeRealtimeChannel === channel) {
            connect();
          }
        }, baseDelay + jitter);
      }
    });
  };

  connect();

  return () => {
    disposed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const ch = activeRealtimeChannel;
    activeRealtimeChannel = null;
    if (ch && supabase) {
      try {
        supabase.removeChannel(ch);
      } catch (err) {
        logSupabaseWarn('realtime_dispose_channel', err);
      }
    }
  };
}

