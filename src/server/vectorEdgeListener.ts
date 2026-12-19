import { createClient, SupabaseClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import { getServerEnv } from './env.js';
import {
  EMBEDDING_DIMENSION,
  EMBEDDING_MODEL,
  FALLBACK_ENRICHMENT_MODEL,
  PRIMARY_ENRICHMENT_MODEL,
  type GeminiAiStatus,
  getGeminiShieldTelemetry,
  isGeminiConfigured,
  runResilientEmbedding,
  runResilientPostEnrichment,
} from './geminiShield.js';
import { fetchWithTimeout, logServerError, logServerWarn } from './logger.js';
import {
  redisCache,
  REDIS_TTL,
  getPostEmbeddingCacheKey,
  getPostAiMetaCacheKey,
  getUserEmbeddingCacheKey,
} from './redisCache.js';

export { EMBEDDING_DIMENSION, EMBEDDING_MODEL, isGeminiConfigured };
export const ENRICHMENT_MODEL = PRIMARY_ENRICHMENT_MODEL;

const supabaseTimedFetch: typeof fetch = (input, init) => {
  const url =
    typeof input === 'string'
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
  const isStorage = url.includes('/storage/v1/object');
  return fetchWithTimeout(url, init, isStorage ? 30_000 : 10_000, 'Server Supabase request');
};

let serverSupabase: SupabaseClient | null = null;
let serverSupabaseConfigKey = '';

const MAX_SCOPED_CLIENTS = 200;
const SCOPED_CLIENT_TTL_MS = 5 * 60_000;
const scopedWriterCache = new Map<string, { client: SupabaseClient; expiresAt: number }>();

export function hasServiceRoleKey(): boolean {
  return Boolean((process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim());
}

const SCHEMA_CAPABILITY_COOLDOWN_MS = 10 * 60_000;
const schemaMismatchCooldownUntil = new Map<string, number>();

export function isSchemaCapabilityBlocked(key: string): boolean {
  const until = schemaMismatchCooldownUntil.get(key) || 0;
  if (until <= Date.now()) {
    if (until > 0) schemaMismatchCooldownUntil.delete(key);
    return false;
  }
  return true;
}

export function markSchemaCapabilityBlocked(key: string): void {
  schemaMismatchCooldownUntil.set(key, Date.now() + SCHEMA_CAPABILITY_COOLDOWN_MS);
}

export function isPgSchemaMismatchError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const anyErr = err as { code?: unknown; message?: unknown; details?: unknown };
  const code = String(anyErr.code || '');
  if (
    code === '42703' ||
    code === '42804' ||
    code === '42883' ||
    code === 'PGRST204' ||
    code === 'PGRST202'
  ) {
    return true;
  }
  const msg = `${String(anyErr.message || '')} ${String(anyErr.details || '')}`.toLowerCase();
  return (
    msg.includes('does not exist') ||
    msg.includes('structure of query does not match function result type')
  );
}

export function getServerSupabase(): SupabaseClient | null {
  const env = getServerEnv();
  const url = env.SUPABASE_URL || '';
  const key = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || '';
  if (!url || !key) return null;

  const configKey = `${url}:${key.slice(0, 12)}:${key.length}`;
  if (serverSupabase && serverSupabaseConfigKey === configKey) {
    return serverSupabase;
  }

  serverSupabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: supabaseTimedFetch },
  });
  serverSupabaseConfigKey = configKey;
  return serverSupabase;
}

/**
 * Returns a Supabase client capable of persisting row updates: uses the Service Role
 * client when configured, or reuses a bounded TTL caller-JWT-scoped client under RLS.
 */
export function getSupabaseWriterClient(bearerToken?: string): SupabaseClient | null {
  if (hasServiceRoleKey()) {
    return getServerSupabase();
  }
  const env = getServerEnv();
  const url = env.SUPABASE_URL || '';
  const anonKey = env.SUPABASE_ANON_KEY || '';
  if (url && anonKey && bearerToken) {
    const tokenHash = crypto.createHash('sha256').update(bearerToken).digest('hex').slice(0, 32);
    const now = Date.now();
    const cached = scopedWriterCache.get(tokenHash);
    if (cached && cached.expiresAt > now) {
      return cached.client;
    }

    if (scopedWriterCache.size >= MAX_SCOPED_CLIENTS) {
      for (const [k, v] of scopedWriterCache.entries()) {
        if (v.expiresAt <= now) scopedWriterCache.delete(k);
      }
      if (scopedWriterCache.size >= MAX_SCOPED_CLIENTS) {
        const oldestKey = scopedWriterCache.keys().next().value;
        if (oldestKey) scopedWriterCache.delete(oldestKey);
      }
    }

    const client = createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: supabaseTimedFetch,
        headers: {
          Authorization: `Bearer ${bearerToken}`,
        },
      },
    });
    scopedWriterCache.set(tokenHash, { client, expiresAt: now + SCOPED_CLIENT_TTL_MS });
    return client;
  }
  return getServerSupabase();
}

/**
 * Parses a PostgREST pgvector value (JSON array or "[0.1,0.2,...]" literal) into a 768-d array.
 */
export function parsePgVector768(raw: unknown): number[] | null {
  if (Array.isArray(raw) && raw.length === EMBEDDING_DIMENSION) {
    return raw.map((n) => Number(n) || 0);
  }
  if (typeof raw === 'string' && raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length === EMBEDDING_DIMENSION) {
        return parsed.map((n) => Number(n) || 0);
      }
    } catch (err) {
      logServerWarn('vectorEdgeListener', 'Malformed pgvector string encountered', err);
      return null;
    }
  }
  return null;
}

/**
 * Normalizes any vector to unit L2 length and fits it to exactly 768 dimensions
 * for pgvector `vector(768)` compatibility.
 */
export function normalizeTo768Dim(rawValues: number[]): number[] {
  const vec = new Array<number>(EMBEDDING_DIMENSION).fill(0);
  if (rawValues.length > 0) {
    for (let i = 0; i < EMBEDDING_DIMENSION; i++) {
      vec[i] = rawValues[i % rawValues.length] || 0;
    }
  }
  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIMENSION; i++) {
    normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq) || 1;
  for (let i = 0; i < EMBEDDING_DIMENSION; i++) {
    vec[i] = Number((vec[i] / norm).toFixed(6));
  }
  return vec;
}

/**
 * Deterministic semantic feature hashing fallback (768-dim) used when
 * GEMINI_API_KEY is not provisioned or upstream AI is temporarily throttled.
 */
export function buildSemanticHashEmbedding768(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIMENSION).fill(0);
  const clean = (text || 'bopoi post').toLowerCase().trim();
  const tokens = clean.split(/[^a-z0-9#]+/).filter(Boolean);

  if (tokens.length === 0) {
    tokens.push('bopoi', 'social');
  }

  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t];
    let h1 = 2166136261;
    let h2 = 16777619;
    for (let i = 0; i < token.length; i++) {
      const code = token.charCodeAt(i);
      h1 ^= code;
      h1 = Math.imul(h1, 16777619);
      h2 ^= code * (i + 1);
      h2 = Math.imul(h2, 1099511628211 & 0xffffffff);
    }
    const idx1 = Math.abs(h1) % EMBEDDING_DIMENSION;
    const idx2 = Math.abs(h2) % EMBEDDING_DIMENSION;
    const sign = (h1 & 1) === 0 ? 1 : -1;
    vec[idx1] += sign * 1.0;
    vec[idx2] += -sign * 0.5;
  }

  return normalizeTo768Dim(vec);
}

export interface PostAiSignals {
  canonicalCategory: string;
  inferredTags: string[];
  qualityMultiplier: number;
  safetyRisk: number;
  model: string;
}

export interface PostEmbeddingEventPayload {
  postId: string;
  type?: string;
  category?: string;
  title?: string;
  content: string;
  hashtags?: string[];
  authorCampus?: string;
}

export async function analyzePostWithGeminiDetailed(
  payload: PostEmbeddingEventPayload
): Promise<{
  signals: PostAiSignals | null;
  aiStatus: GeminiAiStatus;
  retryAfterSeconds?: number;
  errorDetail?: string;
}> {
  const postId = String(payload.postId || '').trim();
  if (postId) {
    const cached = await redisCache.get<PostAiSignals>(getPostAiMetaCacheKey(postId));
    if (cached && typeof cached.qualityMultiplier === 'number') {
      return { signals: cached, aiStatus: 'cache_hit' };
    }
  }

  if (!isGeminiConfigured()) {
    return { signals: null, aiStatus: 'unconfigured' };
  }

  const snippet = [
    payload.type ? `Type: ${payload.type.slice(0, 40)}` : '',
    payload.category ? `Existing Category: ${payload.category.slice(0, 60)}` : '',
    payload.title ? `Title: ${payload.title.slice(0, 180)}` : '',
    `Content: ${String(payload.content || '').slice(0, 1500)}`,
    Array.isArray(payload.hashtags) && payload.hashtags.length > 0
      ? `Hashtags: ${payload.hashtags.slice(0, 10).join(', ')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const res = await runResilientPostEnrichment({
    postId,
    snippet: snippet || 'Social post',
    fallbackCategory: payload.category,
  });

  if (res.signals && postId) {
    await redisCache.setex(
      getPostAiMetaCacheKey(postId),
      REDIS_TTL.POST_EMBEDDING_SECONDS,
      res.signals
    );
  }

  return {
    signals: res.signals,
    aiStatus: res.status,
    retryAfterSeconds: res.retryAfterSeconds,
    errorDetail: res.errorDetail,
  };
}

/**
 * Lightweight write-time classification & quality/safety scoring powered by
 * `gemini-3.5-flash-lite` with automatic fallback to `gemini-4-hydrogen`.
 */
export async function analyzePostWithGemini(
  payload: PostEmbeddingEventPayload
): Promise<PostAiSignals | null> {
  const { signals } = await analyzePostWithGeminiDetailed(payload);
  return signals;
}

export async function getCachedPostAiSignals(postId: string): Promise<PostAiSignals | null> {
  if (!postId) return null;
  return redisCache.get<PostAiSignals>(getPostAiMetaCacheKey(postId));
}

/**
 * Calls Google Gemini API (`gemini-embedding-2`) via Gemini Quota Shield
 * to generate a 768-d semantic vector, returning explicit AI status on fallback.
 */
export async function generateGeminiEmbedding768(
  textPayload: string,
  opts?: { skipGemini?: boolean }
): Promise<{
  embedding: number[];
  model: string;
  fromCache: boolean;
  aiStatus: GeminiAiStatus;
  retryAfterSeconds?: number;
  errorDetail?: string;
}> {
  const normalizedInput = textPayload.trim().slice(0, 3000) || 'Bopoi social post';

  if (!opts?.skipGemini && isGeminiConfigured()) {
    const res = await runResilientEmbedding(normalizedInput);
    if (res.values && res.values.length > 0) {
      return {
        embedding: normalizeTo768Dim(res.values),
        model: res.model,
        fromCache: false,
        aiStatus: res.status,
      };
    }

    return {
      embedding: buildSemanticHashEmbedding768(normalizedInput),
      model: 'semantic-hash-768-fallback',
      fromCache: false,
      aiStatus: res.status,
      retryAfterSeconds: res.retryAfterSeconds,
      errorDetail: res.errorDetail,
    };
  }

  return {
    embedding: buildSemanticHashEmbedding768(normalizedInput),
    model: 'semantic-hash-768-fallback',
    fromCache: false,
    aiStatus: opts?.skipGemini ? 'degraded' : 'unconfigured',
  };
}

export interface VectorListenerStatus {
  processedPostsCount: number;
  lastProcessedPostId: string | null;
  lastProcessedAt: string | null;
  lastModelUsed: string | null;
  realtimeSubscribed: boolean;
  aiConfigured: boolean;
  embeddingModel: string;
  enrichmentModel: string;
  fallbackEnrichmentModel: string;
  geminiShield?: ReturnType<typeof getGeminiShieldTelemetry>;
}

const listenerStats: VectorListenerStatus = {
  processedPostsCount: 0,
  lastProcessedPostId: null,
  lastProcessedAt: null,
  lastModelUsed: null,
  realtimeSubscribed: false,
  aiConfigured: false,
  embeddingModel: EMBEDDING_MODEL,
  enrichmentModel: ENRICHMENT_MODEL,
  fallbackEnrichmentModel: FALLBACK_ENRICHMENT_MODEL,
};

export function buildCompositePostText(
  payload: PostEmbeddingEventPayload,
  aiSignals?: PostAiSignals | null
): string {
  const mergedTags = Array.from(
    new Set([
      ...(Array.isArray(payload.hashtags) ? payload.hashtags : []),
      ...(aiSignals?.inferredTags || []),
    ])
  ).slice(0, 20);

  return [
    payload.type ? `Type: ${payload.type}` : '',
    aiSignals?.canonicalCategory || payload.category
      ? `Category: ${aiSignals?.canonicalCategory || payload.category}`
      : '',
    payload.title ? `Title: ${payload.title}` : '',
    `Content: ${payload.content || ''}`,
    mergedTags.length > 0 ? `Tags: ${mergedTags.join(' ')}` : '',
  ]
    .filter(Boolean)
    .join(' | ');
}

/**
 * Core Edge Listener Processor:
 * 1. Checks Redis cache to avoid duplicate embedding generation
 * 2. Runs resilient Gemini 3.5 Flash-Lite enrichment (fallback to Gemini 4 Hydrogen)
 * 3. Synthesizes enriched structured representation of the post
 * 4. Calls Google Gemini API (`gemini-embedding-2`) for a 768-dim semantic vector
 * 5. Caches vector + AI signals in Redis (`vec:post768:${postId}`, `ai:postmeta:${postId}`)
 * 6. Writes `post_embedding` into `public.social_posts` in Supabase
 */
export async function processNewPostVectorEmbedding(
  payload: PostEmbeddingEventPayload,
  opts?: { bearerToken?: string }
): Promise<{
  postId: string;
  dimensions: number;
  model: string;
  persistedToSupabase: boolean;
  cachedInRedis: boolean;
  embedding: number[];
  aiSignals: PostAiSignals | null;
  aiStatus: GeminiAiStatus;
  aiError?: string;
  retryAfterSeconds?: number;
}> {
  const postId = String(payload.postId || '').trim();
  const cacheKey = getPostEmbeddingCacheKey(postId);

  const [cachedVec, cachedMeta] = await Promise.all([
    redisCache.get<number[]>(cacheKey),
    getCachedPostAiSignals(postId),
  ]);

  if (cachedVec && cachedVec.length === EMBEDDING_DIMENSION) {
    let aiSignals = cachedMeta;
    let aiStatus: GeminiAiStatus = 'cache_hit';
    let aiError: string | undefined;
    let retryAfterSeconds: number | undefined;
    if (!aiSignals && isGeminiConfigured()) {
      const enrichRes = await analyzePostWithGeminiDetailed(payload);
      aiSignals = enrichRes.signals;
      aiStatus = enrichRes.aiStatus;
      aiError = enrichRes.errorDetail;
      retryAfterSeconds = enrichRes.retryAfterSeconds;
    }
    return {
      postId,
      dimensions: cachedVec.length,
      model: 'redis-cache-hit',
      persistedToSupabase: true,
      cachedInRedis: true,
      embedding: cachedVec,
      aiSignals,
      aiStatus,
      aiError,
      retryAfterSeconds,
    };
  }

  let aiSignals = cachedMeta;
  let enrichStatus: GeminiAiStatus = cachedMeta ? 'cache_hit' : 'unconfigured';
  let enrichError: string | undefined;
  let retryAfterSeconds: number | undefined;

  if (!aiSignals && isGeminiConfigured()) {
    const enrichRes = await analyzePostWithGeminiDetailed(payload);
    aiSignals = enrichRes.signals;
    enrichStatus = enrichRes.aiStatus;
    enrichError = enrichRes.errorDetail;
    retryAfterSeconds = enrichRes.retryAfterSeconds;
  }

  const compositeText = buildCompositePostText(payload, aiSignals);
  const {
    embedding,
    model,
    aiStatus: embedStatus,
    retryAfterSeconds: embedRetryAfter,
    errorDetail: embedError,
  } = await generateGeminiEmbedding768(compositeText);

  await redisCache.setex(cacheKey, REDIS_TTL.POST_EMBEDDING_SECONDS, embedding);

  let persistedToSupabase = false;
  const sb = getSupabaseWriterClient(opts?.bearerToken);
  if (sb && /^[0-9a-f-]{36}$/i.test(postId)) {
    try {
      const vectorLiteral = `[${embedding.join(',')}]`;
      const richUpdate: Record<string, unknown> = {
        post_embedding: vectorLiteral,
      };
      const useRichColumns = Boolean(aiSignals) && !isSchemaCapabilityBlocked('social_posts_ai_columns');
      if (useRichColumns && aiSignals) {
        richUpdate.ai_category = aiSignals.canonicalCategory;
        richUpdate.ai_tags = aiSignals.inferredTags;
        richUpdate.ai_quality_multiplier = aiSignals.qualityMultiplier;
        richUpdate.ai_safety_risk = aiSignals.safetyRisk;
      }

      const { error } = await sb.from('social_posts').update(richUpdate).eq('id', postId);
      if (!error) {
        persistedToSupabase = true;
      } else if (useRichColumns) {
        if (isPgSchemaMismatchError(error)) {
          markSchemaCapabilityBlocked('social_posts_ai_columns');
        }
        const { error: vecOnlyErr } = await sb
          .from('social_posts')
          .update({ post_embedding: vectorLiteral })
          .eq('id', postId);
        persistedToSupabase = !vecOnlyErr;
      }
    } catch (err) {
      logServerWarn('vectorEdgeListener', 'Failed persisting post embedding to Supabase', err, {
        postId,
      });
      persistedToSupabase = false;
    }
  }

  listenerStats.processedPostsCount++;
  listenerStats.lastProcessedPostId = postId;
  listenerStats.lastProcessedAt = new Date().toISOString();
  listenerStats.lastModelUsed = model;

  const finalStatus: GeminiAiStatus =
    embedStatus === 'ok'
      ? enrichStatus === 'cache_hit' || enrichStatus === 'unconfigured'
        ? 'ok'
        : enrichStatus
      : embedStatus;

  return {
    postId,
    dimensions: embedding.length,
    model,
    persistedToSupabase,
    cachedInRedis: true,
    embedding,
    aiSignals: aiSignals || null,
    aiStatus: finalStatus,
    aiError: embedError || enrichError,
    retryAfterSeconds: embedRetryAfter || retryAfterSeconds,
  };
}

/**
 * Generates or retrieves a cached 768-dim User Tower embedding vector based on
 * the user's campus, bio, interest tags, and recently engaged post text,
 * syncing `profiles.user_embedding` in Supabase to survive serverless cold starts.
 */
export async function getOrCreateUserTowerEmbedding(params: {
  userId: string;
  campus?: string;
  bio?: string;
  interestTags?: string[];
  recentEngagedSignals?: string[];
  bearerToken?: string;
  skipGemini?: boolean;
}): Promise<number[]> {
  const cleanUserId = params.userId || 'guest';
  const cacheKey = getUserEmbeddingCacheKey(cleanUserId);
  const cached = await redisCache.get<number[]>(cacheKey);
  if (cached && cached.length === EMBEDDING_DIMENSION) {
    return cached;
  }

  const isUuid = /^[0-9a-f-]{36}$/i.test(cleanUserId);
  const sb = getSupabaseWriterClient(params.bearerToken);
  let dbInterestTags: string[] = [];

  if (sb && isUuid) {
    try {
      const { data: prof } = await sb
        .from('profiles')
        .select('user_embedding, interest_tags')
        .eq('id', cleanUserId)
        .maybeSingle();
      if (Array.isArray(prof?.interest_tags)) {
        dbInterestTags = prof.interest_tags.map((t: unknown) => String(t));
      }
      const existingVec = parsePgVector768(prof?.user_embedding);
      if (existingVec && !(params.recentEngagedSignals && params.recentEngagedSignals.length > 0)) {
        await redisCache.setex(cacheKey, REDIS_TTL.USER_EMBEDDING_SECONDS, existingVec);
        return existingVec;
      }
    } catch (err) {
      logServerWarn('vectorEdgeListener', 'Failed loading persisted user_embedding', err, {
        userId: cleanUserId,
      });
    }
  }

  const mergedInterests = Array.from(
    new Set([...(params.interestTags || []), ...dbInterestTags])
  ).slice(0, 20);

  const userContextText = [
    params.bio ? `Bio: ${params.bio}` : '',
    mergedInterests.length ? `Interests: ${mergedInterests.join(', ')}` : 'Interests: Banter & Hot Takes, Confessions, Lifestyle',
    params.recentEngagedSignals?.length
      ? `Recent Activity: ${params.recentEngagedSignals.slice(0, 8).join(' | ')}`
      : '',
  ]
    .filter(Boolean)
    .join(' | ');

  const { embedding } = await generateGeminiEmbedding768(userContextText, {
    skipGemini: params.skipGemini,
  });
  await redisCache.setex(cacheKey, REDIS_TTL.USER_EMBEDDING_SECONDS, embedding);

  if (sb && isUuid && !params.skipGemini) {
    try {
      await sb
        .from('profiles')
        .update({ user_embedding: `[${embedding.join(',')}]` })
        .eq('id', cleanUserId);
    } catch (err) {
      logServerWarn('vectorEdgeListener', 'Failed persisting user_embedding to profiles', err, {
        userId: cleanUserId,
      });
    }
  }

  return embedding;
}

let realtimeConnecting = false;
let activeVectorChannel: ReturnType<SupabaseClient['channel']> | null = null;
let shutdownHookBound = false;

export function startSupabaseVectorEdgeSubscription(): void {
  try {
    getServerEnv();
  } catch (envErr) {
    logServerWarn('vectorEdgeListener', 'Skipping Realtime subscription due to env config', envErr);
    return;
  }

  const sb = getServerSupabase();
  if (!sb || listenerStats.realtimeSubscribed || realtimeConnecting) return;

  if (!shutdownHookBound) {
    shutdownHookBound = true;
    const cleanup = () => {
      if (activeVectorChannel && serverSupabase) {
        try {
          void serverSupabase.removeChannel(activeVectorChannel);
        } catch {
          // ignore shutdown errors
        }
        activeVectorChannel = null;
        listenerStats.realtimeSubscribed = false;
      }
    };
    process.once('SIGTERM', cleanup);
    process.once('SIGINT', cleanup);
  }

  realtimeConnecting = true;
  try {
    const channel = sb.channel('server_vector_edge_listener')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'social_posts' },
        async (eventPayload) => {
          try {
            const row = eventPayload.new as Record<string, any> | undefined;
            if (!row || !row.id || row.post_embedding) return;
            await processNewPostVectorEmbedding({
              postId: String(row.id),
              type: typeof row.type === 'string' ? row.type : undefined,
              category: typeof row.category === 'string' ? row.category : undefined,
              title: typeof row.title === 'string' ? row.title : undefined,
              content: typeof row.content === 'string' ? row.content : '',
              hashtags: Array.isArray(row.hashtags) ? row.hashtags.map((h: unknown) => String(h)) : [],
              authorCampus: typeof row.author_campus === 'string' ? row.author_campus : undefined,
            });
          } catch (cbErr) {
            logServerError('vectorEdgeListener', 'Realtime post embedding callback failed', cbErr);
          }
        }
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          listenerStats.realtimeSubscribed = true;
          realtimeConnecting = false;
        } else if (
          status === 'CHANNEL_ERROR' ||
          status === 'TIMED_OUT' ||
          status === 'CLOSED'
        ) {
          listenerStats.realtimeSubscribed = false;
          realtimeConnecting = false;
        }
      });
    activeVectorChannel = channel;
  } catch (err) {
    realtimeConnecting = false;
    logServerWarn('vectorEdgeListener', 'Failed initializing Supabase Realtime vector listener', err);
  }
}

export function getVectorListenerStatus(): VectorListenerStatus {
  return {
    ...listenerStats,
    aiConfigured: isGeminiConfigured(),
    embeddingModel: EMBEDDING_MODEL,
    enrichmentModel: ENRICHMENT_MODEL,
    fallbackEnrichmentModel: FALLBACK_ENRICHMENT_MODEL,
    geminiShield: getGeminiShieldTelemetry(),
  };
}
