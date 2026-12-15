import type { SupabaseClient } from '@supabase/supabase-js';
import {
  redisCache,
  REDIS_TTL,
  getAdamicAdarCacheKey,
  getPostEmbeddingCacheKey,
  getPostAiMetaCacheKey,
  invalidateAdamicAdarGraphCache,
} from '../src/server/redisCache.js';
import {
  processNewPostVectorEmbedding,
  getOrCreateUserTowerEmbedding,
  getVectorListenerStatus,
  getServerSupabase,
  getCachedPostAiSignals,
  buildCompositePostText,
  buildSemanticHashEmbedding768,
  parsePgVector768,
  isGeminiConfigured,
  isPgSchemaMismatchError,
  isSchemaCapabilityBlocked,
  markSchemaCapabilityBlocked,
  EMBEDDING_DIMENSION,
  ENRICHMENT_MODEL,
  type PostAiSignals,
} from '../src/server/vectorEdgeListener.js';

import { getServerEnv } from '../src/server/env.js';
import { logServerError, logServerWarn } from '../src/server/logger.js';
import {
  feedCandidatesSchema,
  invalidateGraphSchema,
  parseAndValidateBody,
  pymkSchema,
  sanitizeAiTextField,
  userEmbeddingSchema,
  vectorListenerSchema,
} from './validation.js';

export interface ApiRequest {
  method?: string;
  body?: unknown;
  query?: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string };
}

export interface ApiResponse {
  status: (code: number) => { json: (body: unknown) => void; end?: () => void };
  json?: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getHeader(req: ApiRequest, name: string): string {
  const val = req.headers[name] ?? req.headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0] ?? '';
  return typeof val === 'string' ? val : '';
}

function getClientIp(req: ApiRequest): string {
  const forwarded = getHeader(req, 'x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim().slice(0, 64) || 'unknown';
  return String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

async function checkDistributedRateLimit(
  req: ApiRequest,
  bucket: string,
  maxIpRequests: number,
  options?: { userId?: string; maxUserRequests?: number; windowSeconds?: number }
): Promise<{ limited: boolean; retryAfterSeconds: number; scope?: 'ip' | 'user' }> {
  const windowSeconds = options?.windowSeconds ?? 60;
  const ip = getClientIp(req);
  const ipKey = `rl:${bucket}:ip:${ip}`;
  const ipRes = await redisCache.incrementWindow(ipKey, windowSeconds);
  if (ipRes.count > maxIpRequests) {
    return { limited: true, retryAfterSeconds: ipRes.resetInSeconds, scope: 'ip' };
  }

  if (options?.userId && options.maxUserRequests) {
    const userKey = `rl:${bucket}:usr:${options.userId}`;
    const userRes = await redisCache.incrementWindow(userKey, windowSeconds);
    if (userRes.count > options.maxUserRequests) {
      return { limited: true, retryAfterSeconds: userRes.resetInSeconds, scope: 'user' };
    }
  }

  return { limited: false, retryAfterSeconds: 0 };
}

function sendRateLimited(
  res: ApiResponse,
  retryAfterSeconds: number,
  message = 'AI quota rate limit reached. Please wait a moment and retry.'
): void {
  res.setHeader('Retry-After', String(Math.max(1, retryAfterSeconds)));
  sendJson(res, 429, {
    ok: false,
    code: 'RATE_LIMITED',
    retryAfterSeconds: Math.max(1, retryAfterSeconds),
    error: message,
  });
}

function sendJson(res: ApiResponse, statusCode: number, payload: unknown): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.status(statusCode).json(payload);
}

interface AuthenticatedCaller {
  user: { id: string; email?: string };
  profile: {
    id: string;
    username?: string;
    role?: string;
    is_admin?: boolean;
    is_suspended?: boolean;
  } | null;
  isAdmin: boolean;
  isSuspended: boolean;
}

function extractBearerToken(req: ApiRequest): string | undefined {
  const authHeader = getHeader(req, 'authorization').trim();
  if (!authHeader.toLowerCase().startsWith('bearer ')) return undefined;
  const token = authHeader.slice(7).trim();
  if (!token || token.length > 8192) return undefined;
  return token;
}

async function authenticateRequest(
  req: ApiRequest,
  sb: SupabaseClient | null
): Promise<AuthenticatedCaller | null> {
  if (!sb) return null;
  const token = extractBearerToken(req);
  if (!token) return null;

  try {
    const { data, error } = await sb.auth.getUser(token);
    if (error || !data?.user?.id) return null;

    const { data: profile } = await sb
      .from('profiles')
      .select('id, username, role, is_admin, is_suspended')
      .eq('id', data.user.id)
      .maybeSingle();

    const isAdmin = Boolean(profile?.is_admin || profile?.role === 'admin');
    const isSuspended = Boolean(profile?.is_suspended);
    return {
      user: { id: data.user.id, email: data.user.email },
      profile: profile || null,
      isAdmin,
      isSuspended,
    };
  } catch (err) {
    logServerWarn('retention:auth', 'Bearer authentication check failed', err);
    return null;
  }
}

export async function handleVectorListener(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }

  try {
    getServerEnv();
    const sb = getServerSupabase();
    let callerId: string | undefined;

    if (sb) {
      const caller = await authenticateRequest(req, sb);
      if (!caller) {
        sendJson(res, 401, { ok: false, error: 'Authentication required' });
        return;
      }
      if (caller.isSuspended) {
        sendJson(res, 403, { ok: false, error: 'Account is suspended' });
        return;
      }
      callerId = caller.user.id;
    }

    const rate = await checkDistributedRateLimit(req, 'vector-listener', 40, {
      userId: callerId,
      maxUserRequests: 20,
      windowSeconds: 60,
    });
    if (rate.limited) {
      sendRateLimited(res, rate.retryAfterSeconds);
      return;
    }

    const parsedBody = parseAndValidateBody(req, vectorListenerSchema);
    if (!parsedBody.ok) {
      sendJson(res, 400, { ok: false, error: parsedBody.error });
      return;
    }

    const { postId, type, category, title, content, hashtags, authorCampus } = parsedBody.data;
    const cleanPostId = postId.trim().slice(0, 100);
    if (sb && UUID_REGEX.test(cleanPostId)) {
      const { data: postRow } = await sb
        .from('social_posts')
        .select('id')
        .eq('id', cleanPostId)
        .maybeSingle();
      if (!postRow) {
        sendJson(res, 404, { ok: false, error: 'Target post not found' });
        return;
      }
    }

    const bearerToken = extractBearerToken(req);
    const result = await processNewPostVectorEmbedding(
      {
        postId: cleanPostId,
        type: type ? sanitizeAiTextField(type, 40) : undefined,
        category: category ? sanitizeAiTextField(category, 60) : undefined,
        title: title ? sanitizeAiTextField(title, 180) : undefined,
        content: sanitizeAiTextField(content, 2000),
        hashtags: hashtags.slice(0, 20).map((t) => sanitizeAiTextField(t, 40)).filter(Boolean),
        authorCampus: authorCampus ? sanitizeAiTextField(authorCampus, 80) : undefined,
      },
      { bearerToken }
    );

    sendJson(res, 200, {
      ok: true,
      postId: result.postId,
      dimensions: result.dimensions,
      model: result.model,
      aiConfigured: isGeminiConfigured(),
      aiStatus: result.aiStatus,
      aiError: result.aiError,
      retryAfterSeconds: result.retryAfterSeconds,
      aiSignals: result.aiSignals,
      persistedToSupabase: result.persistedToSupabase,
      cachedInRedis: result.cachedInRedis,
      embedding: result.embedding,
    });
  } catch (err) {
    logServerError('retention:vector-listener', 'Vector generation listener failed', err);
    sendJson(res, 500, { ok: false, error: 'Vector generation listener failed' });
  }
}

export async function handlePymk(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }
  const rate = await checkDistributedRateLimit(req, 'pymk', 90, { windowSeconds: 60 });
  if (rate.limited) {
    sendRateLimited(res, rate.retryAfterSeconds, 'Too many requests. Please slow down.');
    return;
  }

  try {
    getServerEnv();
    const parsedBody = parseAndValidateBody(req, pymkSchema);
    if (!parsedBody.ok) {
      sendJson(res, 400, { ok: false, error: parsedBody.error });
      return;
    }

    const {
      userId,
      username,
      campusId,
      interestTags,
      edges,
      profiles,
      forceRefresh,
    } = parsedBody.data;

    const cacheKey = getAdamicAdarCacheKey(userId || username || 'guest', 'global');

    if (!forceRefresh) {
      const cached = await redisCache.get<any[]>(cacheKey);
      if (cached) {
        sendJson(res, 200, {
          ok: true,
          source: 'redis-cache',
          cacheKey,
          candidates: cached,
          telemetry: redisCache.getTelemetry(),
        });
        return;
      }
    }

    const sb = getServerSupabase();
    const caller = sb ? await authenticateRequest(req, sb) : null;
    let scoredCandidates: any[] = [];

    if (
      sb &&
      caller &&
      userId &&
      UUID_REGEX.test(String(userId)) &&
      (caller.user.id === String(userId) || caller.isAdmin)
    ) {
      const { data: rpcRows, error: rpcErr } = await sb.rpc('compute_adamic_adar_candidates', {
        p_user_id: userId,
        p_campus_id: campusId,
      });

      if (!rpcErr && Array.isArray(rpcRows) && rpcRows.length > 0) {
        scoredCandidates = rpcRows.map((profile: any) => {
          let finalGraphScore = parseFloat(String(profile.adamic_adar_score || 0));
          if (profile.is_following_user) {
            finalGraphScore *= 2.5;
          }
          return {
            ...profile,
            finalScore: Number(finalGraphScore.toFixed(4)),
          };
        });
      }
    }

    const boundedProfiles = Array.isArray(profiles) ? profiles.slice(0, 500) : [];
    const boundedEdges = Array.isArray(edges) ? edges.slice(0, 2000) : [];
    if (scoredCandidates.length === 0 && boundedProfiles.length > 0) {
      const normMe = String(username || userId || '').toLowerCase();
      const myDirectFollows = new Set<string>();
      const followersOfMe = new Set<string>();
      const outNeighbors = new Map<string, Set<string>>();

      for (const e of boundedEdges) {
        const f = String(e.followerUsername || e.followerId || '').toLowerCase();
        const t = String(e.followingUsername || e.followingId || '').toLowerCase();
        if (!f || !t || f === t) continue;

        let neighborSet = outNeighbors.get(f);
        if (!neighborSet) {
          neighborSet = new Set();
          outNeighbors.set(f, neighborSet);
        }
        neighborSet.add(t);

        if (f === normMe || (userId && e.followerId === userId)) {
          myDirectFollows.add(t);
        }
        if (t === normMe || (userId && e.followingId === userId)) {
          followersOfMe.add(f);
        }
      }

      const adamicScores = new Map<string, { score: number; mutuals: string[] }>();

      for (const mutualNode of myDirectFollows) {
        const secondHopSet = outNeighbors.get(mutualNode);
        if (!secondHopSet) continue;
        const outDegree = Math.max(2, secondHopSet.size);
        const weight = 1.0 / Math.log(outDegree + 1);

        for (const targetNode of secondHopSet) {
          if (targetNode === normMe || myDirectFollows.has(targetNode)) continue;
          const current = adamicScores.get(targetNode) || { score: 0, mutuals: [] };
          current.score += weight;
          if (!current.mutuals.includes(mutualNode)) {
            current.mutuals.push(mutualNode);
          }
          adamicScores.set(targetNode, current);
        }
      }

      scoredCandidates = boundedProfiles
        .filter((p: any) => {
          const uLower = String(p.username || '').toLowerCase();
          return uLower && uLower !== normMe && !myDirectFollows.has(uLower);
        })
        .map((p: any) => {
          const uLower = String(p.username || '').toLowerCase();
          const graphEntry = adamicScores.get(uLower);
          const baseAdamic = graphEntry ? graphEntry.score : 0.15;
          const myInterestSet = new Set(
            (Array.isArray(interestTags) ? interestTags : []).map((t: unknown) =>
              String(t).toLowerCase().trim()
            )
          );
          const candidateInterestText = `${p.bio || ''} ${(
            Array.isArray(p.interestTags) ? p.interestTags : []
          ).join(' ')}`.toLowerCase();
          let sharedInterestBoost = 0;
          myInterestSet.forEach((tag) => {
            if (tag && candidateInterestText.includes(tag)) {
              sharedInterestBoost += 0.22;
            }
          });
          sharedInterestBoost = Math.min(0.55, sharedInterestBoost);
          const verifiedBoost = p.isVerified ? 0.22 : 0;
          const popularityPrior = Math.log10(Math.max(1, (p.followersCount || 0) + 1)) * 0.14;
          const isFollowingUser = followersOfMe.has(uLower);

          let finalScore = baseAdamic + sharedInterestBoost + verifiedBoost + popularityPrior;
          if (isFollowingUser) {
            finalScore *= 2.5;
          }

          return {
            ...p,
            adamicAdarScore: Number(baseAdamic.toFixed(4)),
            mutualCount: graphEntry?.mutuals.length || 0,
            mutualUsernames: graphEntry?.mutuals.slice(0, 3) || [],
            isFollowingYou: isFollowingUser,
            finalScore: Number(finalScore.toFixed(4)),
          };
        })
        .sort((a: any, b: any) => b.finalScore - a.finalScore)
        .slice(0, 50);
    }

    await redisCache.setex(cacheKey, REDIS_TTL.ADAMIC_ADAR_GRAPH_SECONDS, scoredCandidates);

    sendJson(res, 200, {
      ok: true,
      source: 'computed-and-cached',
      cacheKey,
      candidates: scoredCandidates,
      telemetry: redisCache.getTelemetry(),
    });
  } catch (err) {
    logServerError('retention:pymk', 'PYMK graph computation failed', err);
    sendJson(res, 500, { ok: false, error: 'PYMK graph computation failed' });
  }
}

export async function handleInvalidateGraph(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }
  const rate = await checkDistributedRateLimit(req, 'invalidate-graph', 60, { windowSeconds: 60 });
  if (rate.limited) {
    sendRateLimited(res, rate.retryAfterSeconds, 'Too many requests. Please slow down.');
    return;
  }

  try {
    getServerEnv();
    const parsedBody = parseAndValidateBody(req, invalidateGraphSchema);
    if (!parsedBody.ok) {
      sendJson(res, 400, { ok: false, error: parsedBody.error });
      return;
    }

    const body = parsedBody.data;
    const sb = getServerSupabase();
    if (sb) {
      const caller = await authenticateRequest(req, sb);
      if (!caller) {
        sendJson(res, 401, { ok: false, error: 'Authentication required' });
        return;
      }
      const targetUserId = caller.isAdmin ? String(body.userId || caller.user.id) : caller.user.id;
      const targetUsername = caller.isAdmin
        ? String(body.username || caller.profile?.username || '')
        : String(caller.profile?.username || '');
      const removedById = targetUserId ? await invalidateAdamicAdarGraphCache(targetUserId) : 0;
      const removedByUser = targetUsername
        ? await invalidateAdamicAdarGraphCache(targetUsername)
        : 0;
      sendJson(res, 200, {
        ok: true,
        invalidatedKeys: removedById + removedByUser,
        telemetry: redisCache.getTelemetry(),
      });
      return;
    }

    const removedById = body.userId ? await invalidateAdamicAdarGraphCache(body.userId) : 0;
    const removedByUser = body.username
      ? await invalidateAdamicAdarGraphCache(body.username)
      : 0;
    sendJson(res, 200, {
      ok: true,
      invalidatedKeys: removedById + removedByUser,
      telemetry: redisCache.getTelemetry(),
    });
  } catch (err) {
    logServerError('retention:invalidate-graph', 'Graph cache invalidation failed', err);
    sendJson(res, 500, { ok: false, error: 'Failed to invalidate graph cache' });
  }
}

export async function handleUserEmbedding(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }

  try {
    getServerEnv();
    const parsedBody = parseAndValidateBody(req, userEmbeddingSchema);
    if (!parsedBody.ok) {
      sendJson(res, 400, { ok: false, error: parsedBody.error });
      return;
    }

    const body = parsedBody.data;
    const sb = getServerSupabase();
    let effectiveUserId = body.userId.slice(0, 80);
    let callerId: string | undefined;

    if (sb) {
      const caller = await authenticateRequest(req, sb);
      if (!caller) {
        sendJson(res, 401, { ok: false, error: 'Authentication required' });
        return;
      }
      if (caller.isSuspended) {
        sendJson(res, 403, { ok: false, error: 'Account is suspended' });
        return;
      }
      callerId = caller.user.id;
      effectiveUserId = caller.isAdmin ? effectiveUserId : caller.user.id;
    }

    const rate = await checkDistributedRateLimit(req, 'user-embedding', 50, {
      userId: callerId,
      maxUserRequests: 25,
      windowSeconds: 60,
    });
    if (rate.limited) {
      sendRateLimited(res, rate.retryAfterSeconds);
      return;
    }

    const bearerToken = extractBearerToken(req);
    const embedding = await getOrCreateUserTowerEmbedding({
      userId: effectiveUserId,
      campus: body.campus ? sanitizeAiTextField(body.campus, 80) : undefined,
      bio: body.bio ? sanitizeAiTextField(body.bio, 500) : undefined,
      interestTags: body.interestTags.map((t) => sanitizeAiTextField(t, 48)).filter(Boolean),
      recentEngagedSignals: body.recentEngagedSignals
        .map((s) => sanitizeAiTextField(s, 240))
        .filter(Boolean),
      bearerToken,
    });
    sendJson(res, 200, {
      ok: true,
      dimensions: embedding.length,
      aiConfigured: isGeminiConfigured(),
      embedding,
    });
  } catch (err) {
    logServerError('retention:user-embedding', 'Failed to compute user embedding', err);
    sendJson(res, 500, { ok: false, error: 'Failed to compute user embedding' });
  }
}

export async function handleFeedCandidates(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }

  try {
    getServerEnv();
    const sb = getServerSupabase();
    const caller = sb ? await authenticateRequest(req, sb) : null;

    const rate = await checkDistributedRateLimit(req, 'feed-candidates', 75, {
      userId: caller?.user.id,
      maxUserRequests: 40,
      windowSeconds: 60,
    });
    if (rate.limited) {
      sendRateLimited(res, rate.retryAfterSeconds);
      return;
    }

    const parsedBody = parseAndValidateBody(req, feedCandidatesSchema);
    if (!parsedBody.ok) {
      sendJson(res, 400, { ok: false, error: parsedBody.error });
      return;
    }

    const {
      userId,
      bio,
      interestTags,
      recentEngagedSignals,
      postsSnapshot,
    } = parsedBody.data;
    const bearerToken = extractBearerToken(req);

    // Protect Gemini quota from anonymous scraper traffic while giving authenticated users live vectors
    const canInvokeUpstreamGemini = Boolean(caller) && !caller?.isSuspended;
    const effectiveUserId = caller ? caller.user.id : userId.slice(0, 80);

    // 1. Compute or fetch 768-dim User Tower vector from Redis / Supabase / Gemini Embedding 2
    const userEmbedding = await getOrCreateUserTowerEmbedding({
      userId: effectiveUserId,
      bio: sanitizeAiTextField(bio, 500),
      interestTags: interestTags.map((t) => sanitizeAiTextField(t, 48)).filter(Boolean),
      recentEngagedSignals: recentEngagedSignals
        .map((s) => sanitizeAiTextField(s, 240))
        .filter(Boolean),
      bearerToken,
      skipGemini: Boolean(sb) && !canInvokeUpstreamGemini,
    });

    const signals: Record<
      string,
      {
        cosineSimilarity: number;
        serverImpressions?: number;
        serverClicks?: number;
        aiQualityMultiplier?: number;
        aiTopics?: string[];
      }
    > = {};

    // 2. Query Supabase pgvector Two-Tower RPC (`get_personalized_candidates`) first
    // Skip temporarily if the live DB returned 42804/42883/42703 so we don't spam Postgres logs.
    if (sb && !isSchemaCapabilityBlocked('rpc_get_personalized_candidates')) {
      try {
        const vectorLiteral = `[${userEmbedding.join(',')}]`;
        const { data: rpcCandidates, error: rpcError } = await sb.rpc(
          'get_personalized_candidates',
          {
            p_user_embedding: vectorLiteral,
            p_limit: 300,
          }
        );

        if (rpcError) {
          if (isPgSchemaMismatchError(rpcError)) {
            markSchemaCapabilityBlocked('rpc_get_personalized_candidates');
            logServerWarn(
              'retention:feed-candidates',
              'Disabling get_personalized_candidates RPC for 10m due to DB schema/type mismatch; using dot-product fallback',
              rpcError
            );
          }
        } else if (Array.isArray(rpcCandidates)) {
          for (const row of rpcCandidates) {
            if (!row?.id) continue;
            const postId = String(row.id);
            const rawSim = Number(row.cosine_similarity ?? 0.5);

            let meta = await getCachedPostAiSignals(postId);
            if (!meta && typeof row.ai_quality_multiplier === 'number') {
              meta = {
                canonicalCategory: String(row.ai_category || row.category || 'General'),
                inferredTags: Array.isArray(row.ai_tags)
                  ? row.ai_tags.map((t: unknown) => String(t))
                  : [],
                qualityMultiplier: Number(row.ai_quality_multiplier),
                safetyRisk: 0,
                model: ENRICHMENT_MODEL,
              };
              await redisCache.setex(
                getPostAiMetaCacheKey(postId),
                REDIS_TTL.POST_EMBEDDING_SECONDS,
                meta
              );
            }

            const topics = meta
              ? Array.from(new Set([meta.canonicalCategory, ...meta.inferredTags])).slice(0, 6)
              : undefined;

            signals[postId] = {
              cosineSimilarity: Number(Math.min(0.99, Math.max(0.15, rawSim)).toFixed(4)),
              serverImpressions: Number(row.impressions_count || 0),
              serverClicks: Number(row.clicks_count || 0),
              ...(meta
                ? { aiQualityMultiplier: meta.qualityMultiplier, aiTopics: topics }
                : {}),
            };
          }
        }
      } catch (rpcErr) {
        logServerWarn('retention:feed-candidates', 'Supabase pgvector RPC fallback to dot product', rpcErr);
      }
    }

    const snapshot = Array.isArray(postsSnapshot) ? postsSnapshot.slice(0, 300) : [];
    if (sb && snapshot.length > 0) {
      const uuidIds = snapshot
        .map((item) => String(item?.id || '').trim())
        .filter((id) => UUID_REGEX.test(id))
        .slice(0, 150);

      if (uuidIds.length > 0) {
        try {
          let dbRows: any[] | null = null;
          if (!isSchemaCapabilityBlocked('social_posts_ai_columns')) {
            const richRes = await sb
              .from('social_posts')
              .select('id, post_embedding, ai_category, ai_tags, ai_quality_multiplier, ai_safety_risk')
              .in('id', uuidIds);

            if (!richRes.error && Array.isArray(richRes.data)) {
              dbRows = richRes.data;
            } else if (richRes.error && isPgSchemaMismatchError(richRes.error)) {
              markSchemaCapabilityBlocked('social_posts_ai_columns');
            }
          }

          if (!dbRows) {
            const basicRes = await sb
              .from('social_posts')
              .select('id, post_embedding')
              .in('id', uuidIds);
            if (!basicRes.error && Array.isArray(basicRes.data)) {
              dbRows = basicRes.data;
            }
          }

          if (dbRows) {
            await Promise.all(
              dbRows.map(async (row) => {
                const postId = String(row.id);
                const dbVec = parsePgVector768(row.post_embedding);
                if (dbVec) {
                  await redisCache.setex(
                    getPostEmbeddingCacheKey(postId),
                    REDIS_TTL.POST_EMBEDDING_SECONDS,
                    dbVec
                  );
                }
                if (typeof row.ai_quality_multiplier === 'number') {
                  const meta: PostAiSignals = {
                    canonicalCategory: String(row.ai_category || 'General'),
                    inferredTags: Array.isArray(row.ai_tags)
                      ? row.ai_tags.map((t: unknown) => String(t))
                      : [],
                    qualityMultiplier: Number(row.ai_quality_multiplier),
                    safetyRisk: Number(row.ai_safety_risk || 0),
                    model: ENRICHMENT_MODEL,
                  };
                  await redisCache.setex(
                    getPostAiMetaCacheKey(postId),
                    REDIS_TTL.POST_EMBEDDING_SECONDS,
                    meta
                  );
                }
              })
            );
          }
        } catch (hydrationErr) {
          logServerWarn('retention:feed-candidates', 'Non-fatal DB vector hydration fallback', hydrationErr);
        }
      }
    }

    if (snapshot.length > 0 && isGeminiConfigured() && (!sb || canInvokeUpstreamGemini)) {
      const backfillRate = await checkDistributedRateLimit(req, 'feed-ai-backfill', 20, {
        userId: caller?.user.id,
        maxUserRequests: 12,
        windowSeconds: 60,
      });

      if (!backfillRate.limited) {
        const toBackfill: typeof snapshot = [];
        for (const item of snapshot) {
          if (!item?.id || !item?.content) continue;
          const postId = String(item.id);
          const [hasVec, hasMeta] = await Promise.all([
            redisCache.get<number[]>(getPostEmbeddingCacheKey(postId)),
            getCachedPostAiSignals(postId),
          ]);
          if (!hasVec || !hasMeta) {
            toBackfill.push(item);
            if (toBackfill.length >= 4) break;
          }
        }

        if (toBackfill.length > 0) {
          await Promise.allSettled(
            toBackfill.map((item) =>
              processNewPostVectorEmbedding(
                {
                  postId: String(item.id).slice(0, 100),
                  type: item.type ? sanitizeAiTextField(item.type, 40) : undefined,
                  category: item.category ? sanitizeAiTextField(item.category, 60) : undefined,
                  title: item.title ? sanitizeAiTextField(item.title, 180) : undefined,
                  content: sanitizeAiTextField(item.content || '', 2000),
                  hashtags: Array.isArray(item.hashtags)
                    ? item.hashtags.slice(0, 20).map((t) => sanitizeAiTextField(t, 40)).filter(Boolean)
                    : [],
                  authorCampus: item.authorCampus ? sanitizeAiTextField(item.authorCampus, 80) : undefined,
                },
                { bearerToken }
              )
            )
          );
        }
      }
    }

    for (const item of snapshot) {
      if (!item?.id) continue;
      const postId = String(item.id);
      const cachedMeta = await getCachedPostAiSignals(postId);
      const aiTopics = cachedMeta
        ? Array.from(new Set([cachedMeta.canonicalCategory, ...cachedMeta.inferredTags])).slice(0, 6)
        : undefined;

      if (signals[postId]) {
        if (cachedMeta && signals[postId].aiQualityMultiplier === undefined) {
          signals[postId].aiQualityMultiplier = cachedMeta.qualityMultiplier;
          signals[postId].aiTopics = aiTopics;
        }
        continue;
      }

      let postVec = await redisCache.get<number[]>(getPostEmbeddingCacheKey(postId));
      if (!postVec || postVec.length !== EMBEDDING_DIMENSION) {
        const compositeText = buildCompositePostText(
          {
            postId,
            type: item.type,
            category: item.category,
            title: item.title,
            content: item.content || '',
            hashtags: Array.isArray(item.hashtags) ? item.hashtags : [],
            authorCampus: item.authorCampus,
          },
          cachedMeta
        );
        postVec = buildSemanticHashEmbedding768(compositeText);
      }

      let dot = 0;
      const len = Math.min(userEmbedding.length, postVec.length);
      for (let i = 0; i < len; i++) {
        dot += (userEmbedding[i] ?? 0) * (postVec[i] ?? 0);
      }
      const normalizedSim = Math.min(0.99, Math.max(0.15, (dot + 1) / 2));
      signals[postId] = {
        cosineSimilarity: Number(normalizedSim.toFixed(4)),
        ...(cachedMeta
          ? { aiQualityMultiplier: cachedMeta.qualityMultiplier, aiTopics }
          : {}),
      };
    }

    sendJson(res, 200, {
      ok: true,
      dimensions: userEmbedding.length,
      aiConfigured: isGeminiConfigured(),
      scoredCount: Object.keys(signals).length,
      signals,
    });
  } catch (err) {
    logServerError('retention:feed-candidates', 'Two-Tower candidate scoring failed', err);
    sendJson(res, 500, { ok: false, error: 'Two-Tower candidate scoring failed' });
  }
}

export async function handleRetentionTelemetry(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method && req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }

  const sb = getServerSupabase();
  if (sb) {
    const caller = await authenticateRequest(req, sb);
    if (!caller) {
      sendJson(res, 401, { ok: false, error: 'Authentication required' });
      return;
    }
    if (!caller.isAdmin) {
      sendJson(res, 403, { ok: false, error: 'Admin access required' });
      return;
    }
  }

  sendJson(res, 200, {
    ok: true,
    redis: redisCache.getTelemetry(),
    vectorEdgeListener: getVectorListenerStatus(),
  });
}
