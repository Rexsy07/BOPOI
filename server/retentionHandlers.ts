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
  EMBEDDING_DIMENSION,
  ENRICHMENT_MODEL,
  type PostAiSignals,
} from '../src/server/vectorEdgeListener.js';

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

const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function getHeader(req: ApiRequest, name: string): string {
  const val = req.headers[name] ?? req.headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0] ?? '';
  return typeof val === 'string' ? val : '';
}

function getClientIp(req: ApiRequest): string {
  const forwarded = getHeader(req, 'x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(req: ApiRequest, bucket: string, maxRequests: number, windowMs = 60_000): boolean {
  const now = Date.now();
  if (rateBuckets.size > 2000) {
    for (const [k, v] of rateBuckets.entries()) {
      if (v.resetAt <= now) rateBuckets.delete(k);
    }
  }
  const key = `${getClientIp(req)}:${bucket}`;
  const existing = rateBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  if (existing.count >= maxRequests) {
    return true;
  }
  existing.count += 1;
  return false;
}

function parseBody(req: ApiRequest): Record<string, any> {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    try {
      const parsed = JSON.parse(req.body);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof req.body === 'object' ? (req.body as Record<string, any>) : {};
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
  } catch {
    return null;
  }
}

export async function handleVectorListener(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }
  if (checkRateLimit(req, 'vector-listener', 45)) {
    sendJson(res, 429, { ok: false, error: 'Too many requests. Please slow down.' });
    return;
  }

  try {
    const sb = getServerSupabase();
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
    }

    const { postId, type, category, title, content, hashtags, authorCampus } = parseBody(req);
    if (!postId || !content) {
      sendJson(res, 400, { ok: false, error: 'postId and content are required' });
      return;
    }

    const cleanPostId = String(postId).trim().slice(0, 100);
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
        type: typeof type === 'string' ? type.slice(0, 40) : undefined,
        category: typeof category === 'string' ? category.slice(0, 60) : undefined,
        title: typeof title === 'string' ? title.slice(0, 180) : undefined,
        content: String(content).slice(0, 4000),
        hashtags: Array.isArray(hashtags)
          ? hashtags.slice(0, 20).map((t) => String(t).slice(0, 40))
          : [],
        authorCampus: typeof authorCampus === 'string' ? authorCampus.slice(0, 80) : undefined,
      },
      { bearerToken }
    );

    sendJson(res, 200, {
      ok: true,
      postId: result.postId,
      dimensions: result.dimensions,
      model: result.model,
      aiConfigured: isGeminiConfigured(),
      aiSignals: result.aiSignals,
      persistedToSupabase: result.persistedToSupabase,
      cachedInRedis: result.cachedInRedis,
      embedding: result.embedding,
    });
  } catch {
    sendJson(res, 500, { ok: false, error: 'Vector generation listener failed' });
  }
}

export async function handlePymk(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }
  if (checkRateLimit(req, 'pymk', 90)) {
    sendJson(res, 429, { ok: false, error: 'Too many requests. Please slow down.' });
    return;
  }

  try {
    const {
      userId,
      username,
      campusId = 'global',
      interestTags = [],
      edges = [],
      profiles = [],
      forceRefresh = false,
    } = parseBody(req);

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

        if (!outNeighbors.has(f)) outNeighbors.set(f, new Set());
        outNeighbors.get(f)!.add(t);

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
  } catch {
    sendJson(res, 500, { ok: false, error: 'PYMK graph computation failed' });
  }
}

export async function handleInvalidateGraph(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }
  if (checkRateLimit(req, 'invalidate-graph', 60)) {
    sendJson(res, 429, { ok: false, error: 'Too many requests. Please slow down.' });
    return;
  }

  const body = parseBody(req);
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

  const removedById = body.userId ? await invalidateAdamicAdarGraphCache(String(body.userId)) : 0;
  const removedByUser = body.username
    ? await invalidateAdamicAdarGraphCache(String(body.username))
    : 0;
  sendJson(res, 200, {
    ok: true,
    invalidatedKeys: removedById + removedByUser,
    telemetry: redisCache.getTelemetry(),
  });
}

export async function handleUserEmbedding(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }
  if (checkRateLimit(req, 'user-embedding', 60)) {
    sendJson(res, 429, { ok: false, error: 'Too many requests. Please slow down.' });
    return;
  }

  try {
    const body = parseBody(req);
    const sb = getServerSupabase();
    let effectiveUserId = String(body.userId || 'guest').slice(0, 80);

    if (sb) {
      const caller = await authenticateRequest(req, sb);
      if (!caller) {
        sendJson(res, 401, { ok: false, error: 'Authentication required' });
        return;
      }
      effectiveUserId = caller.isAdmin ? effectiveUserId : caller.user.id;
    }

    const bearerToken = extractBearerToken(req);
    const embedding = await getOrCreateUserTowerEmbedding({
      userId: effectiveUserId,
      campus: typeof body.campus === 'string' ? body.campus.slice(0, 80) : undefined,
      bio: typeof body.bio === 'string' ? body.bio.slice(0, 500) : undefined,
      interestTags: Array.isArray(body.interestTags) ? body.interestTags.slice(0, 20) : [],
      recentEngagedSignals: Array.isArray(body.recentEngagedSignals)
        ? body.recentEngagedSignals.slice(0, 12)
        : [],
      bearerToken,
    });
    sendJson(res, 200, {
      ok: true,
      dimensions: embedding.length,
      aiConfigured: isGeminiConfigured(),
      embedding,
    });
  } catch {
    sendJson(res, 500, { ok: false, error: 'Failed to compute user embedding' });
  }
}

export async function handleFeedCandidates(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }
  if (checkRateLimit(req, 'feed-candidates', 90)) {
    sendJson(res, 429, { ok: false, error: 'Too many requests. Please slow down.' });
    return;
  }

  try {
    const {
      userId = 'guest',
      bio = '',
      interestTags = [],
      recentEngagedSignals = [],
      postsSnapshot = [],
    } = parseBody(req);
    const bearerToken = extractBearerToken(req);

    // 1. Compute or fetch 768-dim User Tower vector from Redis / Supabase / Gemini Embedding 2
    const userEmbedding = await getOrCreateUserTowerEmbedding({
      userId: String(userId).slice(0, 80),
      bio: String(bio).slice(0, 500),
      interestTags: Array.isArray(interestTags) ? interestTags.slice(0, 20) : [],
      recentEngagedSignals: Array.isArray(recentEngagedSignals)
        ? recentEngagedSignals.slice(0, 12)
        : [],
      bearerToken,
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
    const sb = getServerSupabase();
    if (sb) {
      try {
        const vectorLiteral = `[${userEmbedding.join(',')}]`;
        const { data: rpcCandidates, error: rpcError } = await sb.rpc(
          'get_personalized_candidates',
          {
            p_user_embedding: vectorLiteral,
            p_limit: 300,
          }
        );

        if (!rpcError && Array.isArray(rpcCandidates)) {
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
      } catch {
        // Fallback to server-side 768-dim vector dot product below
      }
    }

    // 3. Hydrate Redis from Supabase DB on cold starts before running Gemini backfill
    const snapshot = Array.isArray(postsSnapshot) ? postsSnapshot.slice(0, 300) : [];
    if (sb && snapshot.length > 0) {
      const uuidIds = snapshot
        .map((item) => String(item?.id || '').trim())
        .filter((id) => UUID_REGEX.test(id))
        .slice(0, 150);

      if (uuidIds.length > 0) {
        try {
          let dbRows: any[] | null = null;
          const richRes = await sb
            .from('social_posts')
            .select('id, post_embedding, ai_category, ai_tags, ai_quality_multiplier, ai_safety_risk')
            .in('id', uuidIds);

          if (!richRes.error && Array.isArray(richRes.data)) {
            dbRows = richRes.data;
          } else {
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
        } catch {
          // Non-fatal DB hydration fallback
        }
      }
    }

    // 4. Lazy-enrich & embed up to 8 uncached recent posts via Gemini when GEMINI_API_KEY is active
    if (snapshot.length > 0 && isGeminiConfigured()) {
      const toBackfill: any[] = [];
      for (const item of snapshot) {
        if (!item?.id || !item?.content) continue;
        const postId = String(item.id);
        const [hasVec, hasMeta] = await Promise.all([
          redisCache.get<number[]>(getPostEmbeddingCacheKey(postId)),
          getCachedPostAiSignals(postId),
        ]);
        if (!hasVec || !hasMeta) {
          toBackfill.push(item);
          if (toBackfill.length >= 8) break;
        }
      }

      if (toBackfill.length > 0) {
        await Promise.allSettled(
          toBackfill.map((item) =>
            processNewPostVectorEmbedding(
              {
                postId: String(item.id).slice(0, 100),
                type: typeof item.type === 'string' ? item.type.slice(0, 40) : undefined,
                category: typeof item.category === 'string' ? item.category.slice(0, 60) : undefined,
                title: typeof item.title === 'string' ? item.title.slice(0, 180) : undefined,
                content: String(item.content || '').slice(0, 4000),
                hashtags: Array.isArray(item.hashtags)
                  ? item.hashtags.slice(0, 20).map((t: unknown) => String(t).slice(0, 40))
                  : [],
                authorCampus:
                  typeof item.authorCampus === 'string' ? item.authorCampus.slice(0, 80) : undefined,
              },
              { bearerToken }
            )
          )
        );
      }
    }

    // 4. Score all remaining snapshot candidates with exact 768-dim cosine + AI metadata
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
        dot += userEmbedding[i] * postVec[i];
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
  } catch {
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
