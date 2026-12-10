import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import {
  redisCache,
  REDIS_TTL,
  getPostEmbeddingCacheKey,
  getPostAiMetaCacheKey,
  getUserEmbeddingCacheKey,
} from './redisCache.js';

export const EMBEDDING_DIMENSION = 768;
export const EMBEDDING_MODEL = 'gemini-embedding-2';
export const ENRICHMENT_MODEL = 'gemini-3.1-flash-lite';

let aiClient: GoogleGenAI | null = null;
let aiClientKeySnapshot = '';

export function isGeminiConfigured(): boolean {
  return Boolean((process.env.GEMINI_API_KEY || '').trim());
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;
  if (!aiClient || aiClientKeySnapshot !== apiKey) {
    aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    aiClientKeySnapshot = apiKey;
  }
  return aiClient;
}

let serverSupabase: SupabaseClient | null = null;

export function hasServiceRoleKey(): boolean {
  return Boolean((process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim());
}

export function getServerSupabase(): SupabaseClient | null {
  if (serverSupabase) return serverSupabase;
  const url = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || '';
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    '';
  if (!url || !key) return null;
  serverSupabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return serverSupabase;
}

/**
 * Returns a Supabase client capable of persisting row updates: uses the Service Role
 * client when configured, or falls back to a caller-JWT-scoped client under RLS.
 */
export function getSupabaseWriterClient(bearerToken?: string): SupabaseClient | null {
  if (hasServiceRoleKey()) {
    return getServerSupabase();
  }
  const url = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || '';
  const anonKey = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '';
  if (url && anonKey && bearerToken) {
    return createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        headers: {
          Authorization: `Bearer ${bearerToken}`,
        },
      },
    });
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
    } catch {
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
 * GEMINI_API_KEY is not provisioned, ensuring pgvector pipelines
 * and cosine similarity always receive unit-normalized 768-d vectors.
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

const VALID_PLATFORM_CATEGORIES = [
  'Banter & Hot Takes',
  'Confessions',
  'Dating & Relationships',
  'Lifestyle',
  'Pop Culture & Music',
  'Tech & Gaming',
  'Money & Hustle',
  'Fashion & Style',
  'Anonymous Q&A',
  'Polls & Debates',
  'General',
];

function sanitizeTagList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const cleaned = String(entry || '')
      .toLowerCase()
      .replace(/^#+/, '')
      .replace(/[^a-z0-9\s_-]/g, '')
      .trim()
      .slice(0, 32);
    if (cleaned.length >= 2 && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
      if (out.length >= 5) break;
    }
  }
  return out;
}

/**
 * Lightweight write-time classification & quality/safety scoring powered by
 * `gemini-3.1-flash-lite` (ThinkingLevel.MINIMAL + structured JSON schema).
 * Extracts implicit campus topics & slang, computes a bounded feed quality
 * multiplier [0.35, 1.35], and scores safetyRisk so toxic rage-bait does not
 * ride engagement velocity.
 */
export async function analyzePostWithGemini(
  payload: PostEmbeddingEventPayload
): Promise<PostAiSignals | null> {
  const postId = String(payload.postId || '').trim();
  if (postId) {
    const cached = await redisCache.get<PostAiSignals>(getPostAiMetaCacheKey(postId));
    if (cached && typeof cached.qualityMultiplier === 'number') {
      return cached;
    }
  }

  const ai = getGeminiClient();
  if (!ai) return null;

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

  try {
    const response = await ai.models.generateContent({
      model: ENRICHMENT_MODEL,
      contents: snippet || 'Social post',
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
        systemInstruction:
          'You rank posts on Bopoi, a Gen-Z and young-adult social and anonymous Q&A platform. ' +
          `Classify the post into one canonicalCategory from: ${VALID_PLATFORM_CATEGORIES.join(', ')}. ` +
          'Extract 2 to 5 concise lowercase inferredTags capturing the real topic, mood, or internet slang (even without hashtags). ' +
          'Score qualityMultiplier between 0.45 and 1.35: 1.0 is normal banter/chatter, 1.15-1.35 is genuinely funny, relatable, insightful, or engaging Gen-Z content, 0.45-0.75 is low-effort spam, gibberish, or copy-paste bait. ' +
          'Score safetyRisk between 0.0 and 1.0: >= 0.85 only for severe targeted harassment, doxxing, hate speech, violence threats, or scams.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            canonicalCategory: { type: Type.STRING },
            inferredTags: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            qualityMultiplier: { type: Type.NUMBER },
            safetyRisk: { type: Type.NUMBER },
          },
          required: ['canonicalCategory', 'inferredTags', 'qualityMultiplier', 'safetyRisk'],
        },
      },
    });

    const parsed = JSON.parse((response.text ?? '{}').trim()) as {
      canonicalCategory?: unknown;
      inferredTags?: unknown;
      qualityMultiplier?: unknown;
      safetyRisk?: unknown;
    };

    const rawCategory = String(parsed.canonicalCategory || payload.category || 'General').trim();
    const canonicalCategory =
      VALID_PLATFORM_CATEGORIES.find((c) => c.toLowerCase() === rawCategory.toLowerCase()) ||
      rawCategory.slice(0, 40) ||
      'General';

    const safetyRisk = Math.min(1, Math.max(0, Number(parsed.safetyRisk) || 0));
    let qualityMultiplier = Number(parsed.qualityMultiplier);
    if (!Number.isFinite(qualityMultiplier)) qualityMultiplier = 1.0;
    qualityMultiplier = Math.min(1.35, Math.max(0.45, qualityMultiplier));
    if (safetyRisk >= 0.85) {
      qualityMultiplier = Math.min(qualityMultiplier, 0.35);
    }

    const result: PostAiSignals = {
      canonicalCategory,
      inferredTags: sanitizeTagList(parsed.inferredTags),
      qualityMultiplier: Number(qualityMultiplier.toFixed(3)),
      safetyRisk: Number(safetyRisk.toFixed(3)),
      model: ENRICHMENT_MODEL,
    };

    if (postId) {
      await redisCache.setex(
        getPostAiMetaCacheKey(postId),
        REDIS_TTL.POST_EMBEDDING_SECONDS,
        result
      );
    }
    return result;
  } catch {
    console.warn('[VectorEdgeListener] Gemini enrichment fallback triggered');
    return null;
  }
}

export async function getCachedPostAiSignals(postId: string): Promise<PostAiSignals | null> {
  if (!postId) return null;
  return redisCache.get<PostAiSignals>(getPostAiMetaCacheKey(postId));
}

/**
 * Calls Google Gemini API (`gemini-embedding-2`) to generate a 768-d
 * semantic vector for a post or user profile context.
 */
export async function generateGeminiEmbedding768(textPayload: string): Promise<{
  embedding: number[];
  model: string;
  fromCache: boolean;
}> {
  const ai = getGeminiClient();
  const normalizedInput = textPayload.trim().slice(0, 4000) || 'Bopoi social post';

  if (ai) {
    try {
      const response = await ai.models.embedContent({
        model: EMBEDDING_MODEL,
        contents: [normalizedInput],
        config: {
          outputDimensionality: EMBEDDING_DIMENSION,
        },
      });
      const rawValues = response.embeddings?.[0]?.values;
      if (Array.isArray(rawValues) && rawValues.length > 0) {
        return {
          embedding: normalizeTo768Dim(rawValues),
          model: EMBEDDING_MODEL,
          fromCache: false,
        };
      }
    } catch {
      console.warn('[VectorEdgeListener] Gemini embedContent fallback triggered');
    }
  }

  return {
    embedding: buildSemanticHashEmbedding768(normalizedInput),
    model: 'semantic-hash-768-fallback',
    fromCache: false,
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
 * 2. Runs lightweight Gemini 3.1 Flash-Lite enrichment (topic/tags/quality/safety)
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
}> {
  const postId = String(payload.postId || '').trim();
  const cacheKey = getPostEmbeddingCacheKey(postId);

  const [cachedVec, cachedMeta] = await Promise.all([
    redisCache.get<number[]>(cacheKey),
    getCachedPostAiSignals(postId),
  ]);

  if (cachedVec && cachedVec.length === EMBEDDING_DIMENSION) {
    const aiSignals =
      cachedMeta || (isGeminiConfigured() ? await analyzePostWithGemini(payload) : null);
    return {
      postId,
      dimensions: cachedVec.length,
      model: 'redis-cache-hit',
      persistedToSupabase: true,
      cachedInRedis: true,
      embedding: cachedVec,
      aiSignals,
    };
  }

  const aiSignals = isGeminiConfigured() ? await analyzePostWithGemini(payload) : cachedMeta;
  const compositeText = buildCompositePostText(payload, aiSignals);
  const { embedding, model } = await generateGeminiEmbedding768(compositeText);

  await redisCache.setex(cacheKey, REDIS_TTL.POST_EMBEDDING_SECONDS, embedding);

  let persistedToSupabase = false;
  const sb = getSupabaseWriterClient(opts?.bearerToken);
  if (sb && /^[0-9a-f-]{36}$/i.test(postId)) {
    try {
      const vectorLiteral = `[${embedding.join(',')}]`;
      const richUpdate: Record<string, unknown> = {
        post_embedding: vectorLiteral,
      };
      if (aiSignals) {
        richUpdate.ai_category = aiSignals.canonicalCategory;
        richUpdate.ai_tags = aiSignals.inferredTags;
        richUpdate.ai_quality_multiplier = aiSignals.qualityMultiplier;
        richUpdate.ai_safety_risk = aiSignals.safetyRisk;
      }

      const { error } = await sb.from('social_posts').update(richUpdate).eq('id', postId);
      if (!error) {
        persistedToSupabase = true;
      } else {
        // Fallback if database has post_embedding without optional ai_* columns yet
        const { error: vecOnlyErr } = await sb
          .from('social_posts')
          .update({ post_embedding: vectorLiteral })
          .eq('id', postId);
        persistedToSupabase = !vecOnlyErr;
      }
    } catch {
      persistedToSupabase = false;
    }
  }

  listenerStats.processedPostsCount++;
  listenerStats.lastProcessedPostId = postId;
  listenerStats.lastProcessedAt = new Date().toISOString();
  listenerStats.lastModelUsed = model;

  return {
    postId,
    dimensions: embedding.length,
    model,
    persistedToSupabase,
    cachedInRedis: true,
    embedding,
    aiSignals: aiSignals || null,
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
    } catch {
      // Proceed to compute fresh user embedding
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

  const { embedding } = await generateGeminiEmbedding768(userContextText);
  await redisCache.setex(cacheKey, REDIS_TTL.USER_EMBEDDING_SECONDS, embedding);

  if (sb && isUuid) {
    try {
      await sb
        .from('profiles')
        .update({ user_embedding: `[${embedding.join(',')}]` })
        .eq('id', cleanUserId);
    } catch {
      // Non-fatal if profiles.user_embedding write is blocked
    }
  }

  return embedding;
}

/**
 * Starts a background Supabase Realtime listener on the server that automatically
 * intercepts any new row inserted into `public.social_posts` without an embedding
 * and generates + persists its 768-dim Gemini embedding vector.
 */
let realtimeConnecting = false;

export function startSupabaseVectorEdgeSubscription(): void {
  const sb = getServerSupabase();
  if (!sb || listenerStats.realtimeSubscribed || realtimeConnecting) return;

  realtimeConnecting = true;
  try {
    sb.channel('server_vector_edge_listener')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'social_posts' },
        async (eventPayload) => {
          const row = eventPayload.new as Record<string, any> | undefined;
          if (!row || !row.id || row.post_embedding) return;
          await processNewPostVectorEmbedding({
            postId: String(row.id),
            type: row.type,
            category: row.category,
            title: row.title,
            content: row.content || '',
            hashtags: Array.isArray(row.hashtags) ? row.hashtags : [],
            authorCampus: row.author_campus,
          });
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
  } catch {
    realtimeConnecting = false;
    // Non-fatal if Realtime isn't enabled on the instance
  }
}

export function getVectorListenerStatus(): VectorListenerStatus {
  return {
    ...listenerStats,
    aiConfigured: isGeminiConfigured(),
    embeddingModel: EMBEDDING_MODEL,
    enrichmentModel: ENRICHMENT_MODEL,
  };
}
