import {
  CACHE_KEYS,
  getPublicFeedCacheKey,
  redisCache,
  REDIS_TTL,
} from '../src/server/redisCache.js';
import { getServerSupabase } from '../src/server/vectorEdgeListener.js';
import {
  COMMUNITY_ROOM_CORE_COLUMNS,
  COMMUNITY_ROOM_EXTENDED_COLUMNS,
  isMissingColumnError,
  MESSAGE_ANSWER_COLUMNS,
  POLL_OPTION_COLUMNS,
  POST_COMMENT_COLUMNS,
  PUBLIC_PROFILE_CORE_COLUMNS,
  PUBLIC_PROFILE_EXTENDED_COLUMNS,
  ROOM_MESSAGE_COLUMNS,
  ROOM_PERSONA_COLUMNS,
  SOCIAL_POST_CORE_COLUMNS,
  SOCIAL_POST_EXTENDED_COLUMNS,
} from '../src/lib/supabaseResilience.js';
import { logServerWarn } from '../src/server/logger.js';
import { authenticateBearerWithCache } from './authSessionCache.js';
import type { ApiRequest, ApiResponse } from './retentionHandlers.js';

const BLOCKED_SCHEMA_TTL_MS = 10 * 60_000;
const blockedSchemas = new Map<string, number>();

function isSchemaBlocked(key: string): boolean {
  const until = blockedSchemas.get(key) || 0;
  if (until <= Date.now()) {
    if (until > 0) blockedSchemas.delete(key);
    return false;
  }
  return true;
}

function blockSchema(key: string): void {
  blockedSchemas.set(key, Date.now() + BLOCKED_SCHEMA_TTL_MS);
}

function getHeader(req: ApiRequest, name: string): string {
  const val = req.headers[name] ?? req.headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0] ?? '';
  return typeof val === 'string' ? val : '';
}

function extractBearerToken(req: ApiRequest): string | undefined {
  const authHeader = getHeader(req, 'authorization').trim();
  if (!authHeader.toLowerCase().startsWith('bearer ')) return undefined;
  const token = authHeader.slice(7).trim();
  return token && token.length <= 8192 ? token : undefined;
}

function getQueryString(req: ApiRequest, key: string): string {
  const raw = req.query?.[key];
  if (Array.isArray(raw)) return String(raw[0] ?? '').trim();
  return raw !== undefined && raw !== null ? String(raw).trim() : '';
}

function setPublicCacheHeaders(res: ApiResponse, maxAgeSeconds: number, staleSeconds: number): void {
  res.setHeader(
    'Cache-Control',
    `public, s-maxage=${maxAgeSeconds}, stale-while-revalidate=${staleSeconds}`
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function getClientIp(req: ApiRequest): string {
  const forwarded = getHeader(req, 'x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim().slice(0, 64) || 'unknown';
  return String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

export interface CachedFeedPayload {
  posts: any[];
  pollCountsByPost: Record<string, { optionCounts: Record<string, number>; total: number }>;
  cachedAt: number;
}

/**
 * GET /api/cache/feed?limit=60&beforeCreatedAt=...
 * Serves a shared, non-personalized social post snapshot backed by Upstash Redis
 * with single-flight stampede protection and stale-while-error fallback.
 */
export async function handleCachedFeed(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method && req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }

  const sb = getServerSupabase();
  if (!sb) {
    res.status(503).json({ ok: false, error: 'Backend unavailable' });
    return;
  }

  const rawLimit = Number(getQueryString(req, 'limit') || 60);
  const batchLimit = Math.min(180, Math.max(30, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 60));
  const rawBefore = getQueryString(req, 'beforeCreatedAt');
  const beforeCreatedAt =
    rawBefore && /^\d{4}-\d{2}-\d{2}T[\d:.+-Z]{4,35}$/.test(rawBefore) ? rawBefore : undefined;

  const cacheKey = getPublicFeedCacheKey(batchLimit, beforeCreatedAt);
  const result = await redisCache.getOrSetWithStale<CachedFeedPayload>(
    cacheKey,
    REDIS_TTL.PUBLIC_FEED_SECONDS,
    REDIS_TTL.PUBLIC_FEED_STALE_SECONDS,
    async () => {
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

        if (beforeCreatedAt) {
          query = query.lt('created_at', beforeCreatedAt);
        }
        return query;
      };

      let postsRes: { data: any[] | null; error: any };
      if (isSchemaBlocked('social_posts_extended')) {
        postsRes = await runPostQuery(SOCIAL_POST_CORE_COLUMNS);
      } else {
        postsRes = await runPostQuery(SOCIAL_POST_EXTENDED_COLUMNS);
        if (postsRes.error && isMissingColumnError(postsRes.error)) {
          blockSchema('social_posts_extended');
          postsRes = await runPostQuery(SOCIAL_POST_CORE_COLUMNS);
        }
      }

      if (postsRes.error || !Array.isArray(postsRes.data)) {
        logServerWarn('cache:feed', 'Origin social_posts query failed', postsRes.error);
        return null;
      }

      const postsRows = postsRes.data;
      const pollPostIds = postsRows
        .filter((r: any) => r.type === 'poll' && r.id)
        .map((r: any) => String(r.id));

      const pollCountsByPost: Record<
        string,
        { optionCounts: Record<string, number>; total: number }
      > = {};

      if (pollPostIds.length > 0) {
        const { data: voteRows, error: voteErr } = await sb
          .from('poll_votes')
          .select('post_id, option_id, user_id')
          .in('post_id', pollPostIds)
          .limit(500);

        if (!voteErr && Array.isArray(voteRows)) {
          const perPostVoterMap = new Map<string, Map<string, string>>();
          for (const voteRow of voteRows as any[]) {
            if (!voteRow?.post_id || !voteRow?.option_id || !voteRow?.user_id) continue;
            const postKey = String(voteRow.post_id);
            let voterMap = perPostVoterMap.get(postKey);
            if (!voterMap) {
              voterMap = new Map<string, string>();
              perPostVoterMap.set(postKey, voterMap);
            }
            voterMap.set(String(voteRow.user_id), String(voteRow.option_id));
          }

          perPostVoterMap.forEach((voterMap, postKey) => {
            const optionCounts: Record<string, number> = {};
            voterMap.forEach((optId) => {
              optionCounts[optId] = (optionCounts[optId] || 0) + 1;
            });
            pollCountsByPost[postKey] = { optionCounts, total: voterMap.size };
          });
        }
      }

      return {
        posts: postsRows,
        pollCountsByPost,
        cachedAt: Date.now(),
      };
    }
  );

  if (!result) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(503).json({ ok: false, error: 'Feed temporarily unavailable' });
    return;
  }

  setPublicCacheHeaders(res, 20, 120);
  res.status(200).json({
    ok: true,
    source: result.source,
    stale: result.stale,
    ...result.data,
  });
}

export interface CachedRoomsPayload {
  rooms: any[];
  cachedAt: number;
}

/**
 * GET /api/cache/rooms
 * Serves a shared public snapshot of community rooms, latest messages,
 * assigned anonymous personas, membership counts, and active presence.
 */
export async function handleCachedRooms(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method && req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }

  const sb = getServerSupabase();
  if (!sb) {
    res.status(503).json({ ok: false, error: 'Backend unavailable' });
    return;
  }

  const result = await redisCache.getOrSetWithStale<CachedRoomsPayload>(
    CACHE_KEYS.PUBLIC_ROOMS,
    REDIS_TTL.PUBLIC_ROOMS_SECONDS,
    REDIS_TTL.PUBLIC_ROOMS_STALE_SECONDS,
    async () => {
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

      let roomRes: { data: any[] | null; error: any } | null = null;
      if (!isSchemaBlocked('community_rooms_extended')) {
        const fullExtended = await runFullRoomsQuery(COMMUNITY_ROOM_EXTENDED_COLUMNS);
        if (!fullExtended.error) {
          roomRes = { data: fullExtended.data as any[] | null, error: null };
        } else if (!isMissingColumnError(fullExtended.error)) {
          logServerWarn('cache:rooms', 'Origin community_rooms query failed', fullExtended.error);
          return null;
        } else {
          blockSchema('community_rooms_extended');
        }
      }

      if (!roomRes) {
        const fullCore = await runFullRoomsQuery(COMMUNITY_ROOM_CORE_COLUMNS);
        if (!fullCore.error) {
          roomRes = { data: fullCore.data as any[] | null, error: null };
        } else if (!isMissingColumnError(fullCore.error)) {
          logServerWarn('cache:rooms', 'Origin core community_rooms query failed', fullCore.error);
          return null;
        }
      }

      if (!roomRes) {
        const coreWithMsgs = await runCoreRoomsQuery();
        if (!coreWithMsgs.error) {
          roomRes = { data: coreWithMsgs.data as any[] | null, error: null };
        } else if (!isMissingColumnError(coreWithMsgs.error)) {
          return null;
        }
      }

      if (!roomRes) {
        const minimal = await runMinimalRoomsQuery();
        if (minimal.error || !Array.isArray(minimal.data)) return null;
        roomRes = { data: minimal.data as any[] | null, error: null };
      }

      if (!Array.isArray(roomRes.data)) return null;
      return {
        rooms: roomRes.data,
        cachedAt: Date.now(),
      };
    }
  );

  if (!result) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(503).json({ ok: false, error: 'Rooms temporarily unavailable' });
    return;
  }

  setPublicCacheHeaders(res, 15, 120);
  res.status(200).json({
    ok: true,
    source: result.source,
    stale: result.stale,
    ...result.data,
  });
}

export interface CachedProfilesPayload {
  profiles: any[];
  follows: any[];
  totalCount?: number;
  cachedAt: number;
}

/**
 * GET /api/cache/profiles
 * Serves public profiles (strictly excluding email) and public follow edges.
 */
export async function handleCachedProfiles(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method && req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }

  const sb = getServerSupabase();
  if (!sb) {
    res.status(503).json({ ok: false, error: 'Backend unavailable' });
    return;
  }

  const result = await redisCache.getOrSetWithStale<CachedProfilesPayload>(
    CACHE_KEYS.PUBLIC_PROFILES,
    REDIS_TTL.PUBLIC_PROFILES_SECONDS,
    REDIS_TTL.PUBLIC_PROFILES_STALE_SECONDS,
    async () => {
      const runProfilesQuery = (columns: string) =>
        sb
          .from('profiles')
          .select(columns)
          .order('followers_count', { ascending: false })
          .limit(1000);

      let profileRes: { data: any[] | null; error: any };
      if (isSchemaBlocked('profiles_extended')) {
        profileRes = await runProfilesQuery(PUBLIC_PROFILE_CORE_COLUMNS);
      } else {
        profileRes = await runProfilesQuery(PUBLIC_PROFILE_EXTENDED_COLUMNS);
        if (profileRes.error && isMissingColumnError(profileRes.error)) {
          blockSchema('profiles_extended');
          profileRes = await runProfilesQuery(PUBLIC_PROFILE_CORE_COLUMNS);
        }
      }

      if (profileRes.error || !Array.isArray(profileRes.data)) {
        logServerWarn('cache:profiles', 'Origin profiles query failed', profileRes.error);
        return null;
      }

      // Explicitly strip any email property before caching publicly
      const sanitizedProfiles = profileRes.data.map((row: any) => {
        const copy = { ...row };
        delete copy.email;
        return copy;
      });

      const [followRes, countRes] = await Promise.all([
        sb
          .from('user_follows')
          .select('follower_id, following_id, created_at')
          .limit(1000),
        sb
          .from('profiles')
          .select('id', { count: 'exact', head: true }),
      ]);

      const exactTotal =
        typeof countRes.count === 'number' ? countRes.count : sanitizedProfiles.length;

      return {
        profiles: sanitizedProfiles,
        follows: Array.isArray(followRes.data) ? followRes.data : [],
        totalCount: exactTotal,
        cachedAt: Date.now(),
      };
    }
  );

  if (!result) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(503).json({ ok: false, error: 'Profiles temporarily unavailable' });
    return;
  }

  setPublicCacheHeaders(res, 60, 300);
  res.status(200).json({
    ok: true,
    source: result.source,
    stale: result.stale,
    ...result.data,
  });
}

export interface CachedAnswersPayload {
  answers: any[];
  cachedAt: number;
}

/**
 * GET /api/cache/answers
 * Serves only public story answers (`is_public = true`, `is_draft = false`).
 */
export async function handleCachedAnswers(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method && req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }

  const sb = getServerSupabase();
  if (!sb) {
    res.status(503).json({ ok: false, error: 'Backend unavailable' });
    return;
  }

  const result = await redisCache.getOrSetWithStale<CachedAnswersPayload>(
    CACHE_KEYS.PUBLIC_ANSWERS,
    REDIS_TTL.PUBLIC_ANSWERS_SECONDS,
    REDIS_TTL.PUBLIC_ANSWERS_STALE_SECONDS,
    async () => {
      const { data, error } = await sb
        .from('message_answers')
        .select(MESSAGE_ANSWER_COLUMNS)
        .eq('is_public', true)
        .eq('is_draft', false)
        .order('created_at', { ascending: false })
        .limit(250);

      if (error || !Array.isArray(data)) {
        logServerWarn('cache:answers', 'Origin message_answers query failed', error);
        return null;
      }

      return {
        answers: data,
        cachedAt: Date.now(),
      };
    }
  );

  if (!result) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(503).json({ ok: false, error: 'Answers temporarily unavailable' });
    return;
  }

  setPublicCacheHeaders(res, 60, 300);
  res.status(200).json({
    ok: true,
    source: result.source,
    stale: result.stale,
    ...result.data,
  });
}

/**
 * POST /api/cache/invalidate
 * Requires authenticated user when Supabase is active to prevent unauthenticated cache-flush abuse.
 */
export async function handleCacheInvalidate(req: ApiRequest, res: ApiResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }

  const sb = getServerSupabase();
  if (sb) {
    const caller = await authenticateBearerWithCache(extractBearerToken(req), sb);
    if (!caller) {
      res.status(401).json({ ok: false, error: 'Authentication required' });
      return;
    }
    const rl = await redisCache.incrementWindow(`rl:cache_inv:${caller.user.id}`, 60);
    if (rl.count > 30) {
      res.status(429).json({ ok: false, error: 'Too many invalidations' });
      return;
    }
  } else {
    const rl = await redisCache.incrementWindow(`rl:cache_inv:${getClientIp(req)}`, 60);
    if (rl.count > 30) {
      res.status(429).json({ ok: false, error: 'Too many invalidations' });
      return;
    }
  }

  const rawBody =
    typeof req.body === 'string'
      ? (() => {
          try {
            return JSON.parse(req.body);
          } catch {
            return {};
          }
        })()
      : (req.body as Record<string, unknown>) || {};

  const allowed = new Set(['feed', 'rooms', 'profiles', 'answers']);
  const scopes = Array.isArray(rawBody?.scopes)
    ? Array.from(
        new Set(
          (rawBody.scopes as unknown[])
            .map((s: unknown) => String(s || '').toLowerCase())
            .filter((s: string) => allowed.has(s))
        )
      )
    : [];

  const tasks: Promise<unknown>[] = [];
  for (const scope of scopes) {
    if (scope === 'feed') tasks.push(redisCache.invalidatePrefix(CACHE_KEYS.PUBLIC_FEED_PREFIX));
    if (scope === 'rooms') tasks.push(redisCache.delMany([CACHE_KEYS.PUBLIC_ROOMS]));
    if (scope === 'profiles') tasks.push(redisCache.delMany([CACHE_KEYS.PUBLIC_PROFILES]));
    if (scope === 'answers') tasks.push(redisCache.delMany([CACHE_KEYS.PUBLIC_ANSWERS]));
  }
  await Promise.all(tasks);

  res.status(200).json({ ok: true, invalidated: scopes });
}
