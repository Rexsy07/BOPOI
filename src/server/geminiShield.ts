import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import crypto from 'crypto';
import { z } from 'zod';
import { logServerError, logServerWarn, withAbortTimeout } from './logger.js';

export const EMBEDDING_DIMENSION = 768;
export const EMBEDDING_MODEL = 'gemini-embedding-2';
export const PRIMARY_ENRICHMENT_MODEL = 'gemini-3.5-flash-lite';
export const FALLBACK_ENRICHMENT_MODEL = 'gemini-4-hydrogen';

export const MAX_ENRICHMENT_PROMPT_CHARS = 1800;
export const MAX_ENRICHMENT_TOKENS_EST = 500;
export const MAX_EMBEDDING_PROMPT_CHARS = 3000;
export const MAX_EMBEDDING_TOKENS_EST = 850;

export type GeminiAiStatus =
  | 'ok'
  | 'fallback_model'
  | 'cache_hit'
  | 'unconfigured'
  | 'rate_limited'
  | 'safety_blocked'
  | 'auth_error'
  | 'degraded';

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
] as const;

const BLOCKED_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'IMAGE_SAFETY',
]);

const enrichmentOutputSchema = z.object({
  canonicalCategory: z.string().min(1).max(60),
  inferredTags: z.array(z.string().min(1).max(40)).max(10),
  qualityMultiplier: z.number().finite().min(0).max(2),
  safetyRisk: z.number().finite().min(0).max(1),
});

interface CircuitState {
  consecutiveFailures: number;
  openUntil: number;
  lastReason: string;
}

const geminiCircuits = new Map<string, CircuitState>();
const inFlightRequests = new Map<string, Promise<unknown>>();

const telemetryStats = {
  totalCalls: 0,
  retries: 0,
  rateLimits: 0,
  modelFallbacks: 0,
  safetyBlocks: 0,
  malformedRetries: 0,
  authErrors: 0,
  coalescedHits: 0,
};

export type GeminiClientLike = Pick<GoogleGenAI, 'models'>;

let aiClient: GoogleGenAI | null = null;
let aiClientKeySnapshot = '';
let testClientOverride: GeminiClientLike | null = null;

export function setGeminiClientForTests(client: GeminiClientLike | null): void {
  testClientOverride = client;
}

export function resetGeminiShieldForTests(): void {
  geminiCircuits.clear();
  inFlightRequests.clear();
  telemetryStats.totalCalls = 0;
  telemetryStats.retries = 0;
  telemetryStats.rateLimits = 0;
  telemetryStats.modelFallbacks = 0;
  telemetryStats.safetyBlocks = 0;
  telemetryStats.malformedRetries = 0;
  telemetryStats.authErrors = 0;
  telemetryStats.coalescedHits = 0;
}

export function isGeminiConfigured(): boolean {
  if (testClientOverride) return true;
  const key = (process.env.GEMINI_API_KEY || '').trim();
  return Boolean(key && !key.includes('your-gemini-api-key'));
}

export function getGeminiClient(): GeminiClientLike | null {
  if (testClientOverride) return testClientOverride;
  if (!isGeminiConfigured()) return null;
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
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

/**
 * Rough, conservative token estimator (~3.6 chars per token for social text)
 * + hard character ceiling so oversized prompts never burn quota.
 */
export function enforcePromptBudget(
  rawText: string,
  maxChars: number,
  maxTokensEst: number
): string {
  const stripped = String(rawText || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/<\s*\/?\s*(system|assistant|developer|instruction|tool_call)\s*>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!stripped) return '';

  const charBudget = Math.min(maxChars, Math.floor(maxTokensEst * 3.6));
  const clipped = stripped.slice(0, charBudget);
  const words = clipped.split(' ').filter(Boolean);
  if (words.length > maxTokensEst) {
    return words.slice(0, maxTokensEst).join(' ');
  }
  return clipped;
}

interface ClassifiedGeminiError {
  status?: number;
  kind: 'rate_limit' | 'transient' | 'auth' | 'not_found' | 'bad_request' | 'timeout' | 'unknown';
  retryable: boolean;
  shouldFallbackModel: boolean;
  retryAfterMs?: number;
  message: string;
}

export function classifyGeminiError(err: unknown): ClassifiedGeminiError {
  const obj = (typeof err === 'object' && err !== null ? err : {}) as Record<string, unknown>;
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof obj.message === 'string'
      ? obj.message
      : String(err);
  const lower = rawMessage.toLowerCase();
  const statusVal =
    typeof obj.status === 'number'
      ? obj.status
      : typeof obj.statusCode === 'number'
      ? obj.statusCode
      : undefined;

  let retryAfterMs: number | undefined;
  const retryMatch = rawMessage.match(/retry[-_\s]?after[:=\s]+(\d+)/i);
  if (retryMatch?.[1]) {
    const secs = Number(retryMatch[1]);
    if (Number.isFinite(secs) && secs > 0 && secs <= 120) {
      retryAfterMs = secs * 1000;
    }
  }

  if (
    statusVal === 429 ||
    lower.includes('429') ||
    lower.includes('resource_exhausted') ||
    lower.includes('too many requests') ||
    lower.includes('quota')
  ) {
    return {
      status: 429,
      kind: 'rate_limit',
      retryable: true,
      shouldFallbackModel: true,
      retryAfterMs,
      message: rawMessage,
    };
  }

  if (
    statusVal === 401 ||
    statusVal === 403 ||
    lower.includes('permission_denied') ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid')
  ) {
    return {
      status: statusVal || 403,
      kind: 'auth',
      retryable: false,
      shouldFallbackModel: false,
      message: rawMessage,
    };
  }

  if (statusVal === 404 || lower.includes('404') || lower.includes('not_found')) {
    return {
      status: 404,
      kind: 'not_found',
      retryable: false,
      shouldFallbackModel: true,
      message: rawMessage,
    };
  }

  if (
    statusVal === 503 ||
    statusVal === 502 ||
    statusVal === 504 ||
    statusVal === 500 ||
    lower.includes('503') ||
    lower.includes('unavailable') ||
    lower.includes('overloaded') ||
    lower.includes('internal') ||
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('fetch failed')
  ) {
    return {
      status: statusVal || 503,
      kind: 'transient',
      retryable: true,
      shouldFallbackModel: true,
      message: rawMessage,
    };
  }

  if (lower.includes('timed out') || lower.includes('abort')) {
    return {
      kind: 'timeout',
      retryable: true,
      shouldFallbackModel: true,
      message: rawMessage,
    };
  }

  if (statusVal === 400 || lower.includes('invalid_argument')) {
    return {
      status: 400,
      kind: 'bad_request',
      retryable: false,
      shouldFallbackModel: true,
      message: rawMessage,
    };
  }

  return {
    status: statusVal,
    kind: 'unknown',
    retryable: false,
    shouldFallbackModel: false,
    message: rawMessage,
  };
}

function isGeminiCircuitOpen(key: string): { open: boolean; retryAfterSeconds: number } {
  const state = geminiCircuits.get(key);
  if (!state) return { open: false, retryAfterSeconds: 0 };
  const remaining = state.openUntil - Date.now();
  if (remaining > 0) {
    return { open: true, retryAfterSeconds: Math.max(1, Math.ceil(remaining / 1000)) };
  }
  geminiCircuits.delete(key);
  return { open: false, retryAfterSeconds: 0 };
}

function recordGeminiSuccess(key: string): void {
  geminiCircuits.delete(key);
}

function recordGeminiFailure(key: string, info: ClassifiedGeminiError): void {
  const prev = geminiCircuits.get(key);
  const failures = (prev?.consecutiveFailures || 0) + 1;

  if (info.kind === 'auth') {
    telemetryStats.authErrors++;
    geminiCircuits.set(key, {
      consecutiveFailures: failures,
      openUntil: Date.now() + 60_000,
      lastReason: info.kind,
    });
    return;
  }

  if (info.kind === 'rate_limit') {
    telemetryStats.rateLimits++;
    const cooldown = info.retryAfterMs ? Math.min(45_000, info.retryAfterMs) : 20_000;
    geminiCircuits.set(key, {
      consecutiveFailures: failures,
      openUntil: failures >= 2 ? Date.now() + cooldown : 0,
      lastReason: info.kind,
    });
    return;
  }

  if (failures >= 3) {
    geminiCircuits.set(key, {
      consecutiveFailures: failures,
      openUntil: Date.now() + 20_000,
      lastReason: info.kind,
    });
  } else {
    geminiCircuits.set(key, {
      consecutiveFailures: failures,
      openUntil: 0,
      lastReason: info.kind,
    });
  }
}

async function sleepWithJitter(attempt: number, baseMs = 350, maxMs = 3000, explicitMs?: number): Promise<void> {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, attempt));
  const jitter = Math.floor(Math.random() * Math.min(450, Math.max(120, exp * 0.4)));
  const delay = explicitMs ? Math.min(4500, explicitMs) : exp + jitter;
  await new Promise((resolve) => setTimeout(resolve, delay));
}

async function runSingleflight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inFlightRequests.get(key);
  if (existing) {
    telemetryStats.coalescedHits++;
    return existing as Promise<T>;
  }
  const promise = fn().finally(() => {
    inFlightRequests.delete(key);
  });
  inFlightRequests.set(key, promise);
  return promise;
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced?.[1] ? fenced[1].trim() : trimmed;
}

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

export interface ResilientEnrichmentResult {
  status: GeminiAiStatus;
  signals: {
    canonicalCategory: string;
    inferredTags: string[];
    qualityMultiplier: number;
    safetyRisk: number;
    model: string;
  } | null;
  retryAfterSeconds?: number;
  errorDetail?: string;
}

export async function runResilientPostEnrichment(params: {
  postId?: string;
  snippet: string;
  fallbackCategory?: string;
}): Promise<ResilientEnrichmentResult> {
  const ai = getGeminiClient();
  if (!ai) {
    return { status: 'unconfigured', signals: null };
  }

  const circuitKey = 'gemini:enrichment';
  const circuit = isGeminiCircuitOpen(circuitKey);
  if (circuit.open) {
    return {
      status: 'rate_limited',
      signals: null,
      retryAfterSeconds: circuit.retryAfterSeconds,
      errorDetail: 'Gemini enrichment circuit breaker is cooling down',
    };
  }

  const boundedPrompt = enforcePromptBudget(
    params.snippet,
    MAX_ENRICHMENT_PROMPT_CHARS,
    MAX_ENRICHMENT_TOKENS_EST
  );
  if (!boundedPrompt) {
    return { status: 'degraded', signals: null, errorDetail: 'Empty prompt after sanitization' };
  }

  const dedupeKey =
    'enrich:' +
    (params.postId
      ? params.postId
      : crypto.createHash('sha256').update(boundedPrompt).digest('hex').slice(0, 20));

  return runSingleflight(dedupeKey, async () => {
    const modelSequence: Array<{ model: string; thinkingLevel: ThinkingLevel }> = [
      { model: PRIMARY_ENRICHMENT_MODEL, thinkingLevel: ThinkingLevel.MINIMAL },
      { model: FALLBACK_ENRICHMENT_MODEL, thinkingLevel: ThinkingLevel.LOW },
    ];

    let lastStatus: GeminiAiStatus = 'degraded';
    let lastErrorDetail = '';
    let lastRetryAfterSeconds: number | undefined;

    for (let mIdx = 0; mIdx < modelSequence.length; mIdx++) {
      const { model, thinkingLevel } = modelSequence[mIdx];
      if (mIdx > 0) {
        telemetryStats.modelFallbacks++;
        logServerWarn('geminiShield', `Switching enrichment to fallback model ${model}`, undefined, {
          postId: params.postId,
        });
      }

      const maxAttempts = 2;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        telemetryStats.totalCalls++;
        try {
          const response = await withAbortTimeout(8_500, `Gemini ${model}`, (abortSignal) =>
            ai.models.generateContent({
              model,
              contents: boundedPrompt,
              config: {
                abortSignal,
                thinkingConfig: { thinkingLevel },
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
                  propertyOrdering: [
                    'canonicalCategory',
                    'inferredTags',
                    'qualityMultiplier',
                    'safetyRisk',
                  ],
                },
              },
            })
          );

          const promptBlockReason = response.promptFeedback?.blockReason;
          const finishReason = response.candidates?.[0]?.finishReason;
          if (
            promptBlockReason ||
            (finishReason && BLOCKED_FINISH_REASONS.has(String(finishReason)))
          ) {
            telemetryStats.safetyBlocks++;
            logServerWarn('geminiShield', 'Gemini response blocked by safety policy', undefined, {
              postId: params.postId,
              model,
              promptBlockReason,
              finishReason,
            });
            recordGeminiSuccess(circuitKey);
            return {
              status: 'safety_blocked',
              signals: {
                canonicalCategory: params.fallbackCategory || 'General',
                inferredTags: [],
                qualityMultiplier: 0.45,
                safetyRisk: 0.9,
                model: `${model}:safety-filtered`,
              },
              errorDetail: `Content flagged by safety filter (${promptBlockReason || finishReason})`,
            };
          }

          const rawText = stripJsonCodeFences(response.text ?? '');
          if (!rawText) {
            throw new SyntaxError('Empty JSON text returned by Gemini');
          }

          const rawJson = JSON.parse(rawText);
          const validated = enrichmentOutputSchema.safeParse(rawJson);
          if (!validated.success) {
            throw new SyntaxError(
              `Zod validation failed: ${validated.error.issues[0]?.message || 'invalid schema'}`
            );
          }

          const parsed = validated.data;
          const canonicalCategory =
            VALID_PLATFORM_CATEGORIES.find(
              (c) => c.toLowerCase() === parsed.canonicalCategory.trim().toLowerCase()
            ) ||
            parsed.canonicalCategory.trim().slice(0, 40) ||
            params.fallbackCategory ||
            'General';

          const safetyRisk = Math.min(1, Math.max(0, parsed.safetyRisk));
          let qualityMultiplier = Math.min(1.35, Math.max(0.45, parsed.qualityMultiplier));
          if (safetyRisk >= 0.85) {
            qualityMultiplier = Math.min(qualityMultiplier, 0.35);
          }

          recordGeminiSuccess(circuitKey);
          return {
            status: mIdx === 0 ? 'ok' : 'fallback_model',
            signals: {
              canonicalCategory,
              inferredTags: sanitizeTagList(parsed.inferredTags),
              qualityMultiplier: Number(qualityMultiplier.toFixed(3)),
              safetyRisk: Number(safetyRisk.toFixed(3)),
              model,
            },
          };
        } catch (err) {
          if (err instanceof SyntaxError) {
            telemetryStats.malformedRetries++;
            lastErrorDetail = err.message;
            logServerWarn('geminiShield', `Malformed Gemini JSON from ${model}`, err, {
              postId: params.postId,
              attempt: attempt + 1,
            });
            if (attempt + 1 < maxAttempts) {
              telemetryStats.retries++;
              await sleepWithJitter(attempt, 200, 800);
              continue;
            }
            break; // try fallback model
          }

          const classified = classifyGeminiError(err);
          lastErrorDetail = classified.message;
          recordGeminiFailure(circuitKey, classified);

          if (classified.kind === 'auth') {
            lastStatus = 'auth_error';
            logServerError('geminiShield', 'Gemini authentication/API key error', err, { model });
            return {
              status: 'auth_error',
              signals: null,
              errorDetail: 'Check GEMINI_API_KEY configuration in Settings > Secrets',
            };
          }

          if (classified.kind === 'rate_limit') {
            lastStatus = 'rate_limited';
            if (classified.retryAfterMs) {
              lastRetryAfterSeconds = Math.ceil(classified.retryAfterMs / 1000);
            }
          }

          logServerWarn('geminiShield', `Gemini ${model} enrichment error (${classified.kind})`, err, {
            postId: params.postId,
            attempt: attempt + 1,
          });

          if (classified.retryable && attempt + 1 < maxAttempts) {
            telemetryStats.retries++;
            await sleepWithJitter(attempt, 350, 2200, classified.retryAfterMs);
            continue;
          }

          if (classified.shouldFallbackModel) {
            break; // try fallback model
          }
          return { status: lastStatus, signals: null, errorDetail: lastErrorDetail };
        }
      }
    }

    return {
      status: lastStatus,
      signals: null,
      retryAfterSeconds: lastRetryAfterSeconds,
      errorDetail: lastErrorDetail || 'Gemini enrichment unavailable',
    };
  });
}

export interface ResilientEmbeddingResult {
  status: GeminiAiStatus;
  values: number[] | null;
  model: string;
  retryAfterSeconds?: number;
  errorDetail?: string;
}

export async function runResilientEmbedding(textPayload: string): Promise<ResilientEmbeddingResult> {
  const ai = getGeminiClient();
  if (!ai) {
    return { status: 'unconfigured', values: null, model: 'unconfigured' };
  }

  const circuitKey = 'gemini:embedding';
  const circuit = isGeminiCircuitOpen(circuitKey);
  if (circuit.open) {
    return {
      status: 'rate_limited',
      values: null,
      model: EMBEDDING_MODEL,
      retryAfterSeconds: circuit.retryAfterSeconds,
      errorDetail: 'Gemini embedding circuit breaker is cooling down',
    };
  }

  const boundedInput =
    enforcePromptBudget(textPayload, MAX_EMBEDDING_PROMPT_CHARS, MAX_EMBEDDING_TOKENS_EST) ||
    'Bopoi social post';
  const dedupeKey = `embed:${crypto.createHash('sha256').update(boundedInput).digest('hex').slice(0, 24)}`;

  return runSingleflight(dedupeKey, async () => {
    const maxAttempts = 3;
    let lastStatus: GeminiAiStatus = 'degraded';
    let lastErrorDetail = '';
    let lastRetryAfterSeconds: number | undefined;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      telemetryStats.totalCalls++;
      try {
        const response = await withAbortTimeout(8_500, 'Gemini embedContent', (abortSignal) =>
          ai.models.embedContent({
            model: EMBEDDING_MODEL,
            contents: [boundedInput],
            config: {
              abortSignal,
              outputDimensionality: EMBEDDING_DIMENSION,
            },
          })
        );

        const rawValues = response.embeddings?.[0]?.values;
        if (Array.isArray(rawValues) && rawValues.length > 0) {
          recordGeminiSuccess(circuitKey);
          return {
            status: 'ok',
            values: rawValues,
            model: EMBEDDING_MODEL,
          };
        }

        lastErrorDetail = 'Empty embedding vector returned';
        logServerWarn('geminiShield', lastErrorDetail, undefined, { attempt: attempt + 1 });
        if (attempt + 1 < maxAttempts) {
          telemetryStats.retries++;
          await sleepWithJitter(attempt, 250, 1200);
        }
      } catch (err) {
        const classified = classifyGeminiError(err);
        lastErrorDetail = classified.message;
        recordGeminiFailure(circuitKey, classified);

        if (classified.kind === 'auth') {
          logServerError('geminiShield', 'Gemini embedding authentication failed', err);
          return {
            status: 'auth_error',
            values: null,
            model: EMBEDDING_MODEL,
            errorDetail: 'Check GEMINI_API_KEY configuration in Settings > Secrets',
          };
        }

        if (classified.kind === 'rate_limit') {
          lastStatus = 'rate_limited';
          if (classified.retryAfterMs) {
            lastRetryAfterSeconds = Math.ceil(classified.retryAfterMs / 1000);
          }
        }

        logServerWarn('geminiShield', `Gemini embedContent error (${classified.kind})`, err, {
          attempt: attempt + 1,
        });

        if (classified.retryable && attempt + 1 < maxAttempts) {
          telemetryStats.retries++;
          await sleepWithJitter(attempt, 350, 2400, classified.retryAfterMs);
          continue;
        }
        break;
      }
    }

    return {
      status: lastStatus,
      values: null,
      model: EMBEDDING_MODEL,
      retryAfterSeconds: lastRetryAfterSeconds,
      errorDetail: lastErrorDetail,
    };
  });
}

export function getGeminiShieldTelemetry() {
  const circuits: Record<string, { open: boolean; retryAfterSeconds: number; failures: number }> = {};
  for (const [k, state] of geminiCircuits.entries()) {
    const remaining = Math.max(0, state.openUntil - Date.now());
    circuits[k] = {
      open: remaining > 0,
      retryAfterSeconds: Math.ceil(remaining / 1000),
      failures: state.consecutiveFailures,
    };
  }
  return {
    ...telemetryStats,
    primaryEnrichmentModel: PRIMARY_ENRICHMENT_MODEL,
    fallbackEnrichmentModel: FALLBACK_ENRICHMENT_MODEL,
    embeddingModel: EMBEDDING_MODEL,
    circuits,
  };
}
