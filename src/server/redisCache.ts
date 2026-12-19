/**
 * Enterprise Redis Caching Layer for Adamic-Adar Graph Scores,
 * Two-Tower User/Post Embeddings, and Multi-Armed Bandit Feed Pools.
 *
 * Automatically connects to Upstash/Redis REST endpoints if configured
 * (`UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`), and falls back
 * seamlessly to a bounded in-memory LRU + TTL cache store with sub-millisecond
 * read latency to minimize real-time Supabase RPC/query load.
 */

import { fetchWithTimeout, logServerWarn } from './logger.js';

interface CacheEntry<T = unknown> {
  value: T;
  expiresAt: number;
  lastAccessedAt: number;
}

export interface RedisCacheTelemetry {
  hits: number;
  misses: number;
  writes: number;
  invalidations: number;
  coalesced: number;
  staleServes: number;
  remoteErrors: number;
  remoteConfigured: boolean;
  remoteHealthy: boolean;
  activeKeys: number;
  hitRate: number;
}

export interface CachedFetchResult<T> {
  data: T;
  source: 'memory-cache' | 'redis-cache' | 'origin' | 'stale-fallback';
  stale: boolean;
}

const MAX_REMOTE_VALUE_BYTES = 900_000;
const REMOTE_FAILURE_THRESHOLD = 3;
const REMOTE_BACKOFF_MS = 15_000;

class TieredRedisCache {
  private memoryStore = new Map<string, CacheEntry>();
  private inFlightLoads = new Map<string, Promise<unknown>>();
  private readonly maxEntries: number;
  private hits = 0;
  private misses = 0;
  private writes = 0;
  private invalidations = 0;
  private coalesced = 0;
  private staleServes = 0;
  private remoteErrors = 0;
  private remoteConsecutiveFailures = 0;
  private remoteBackoffUntil = 0;

  constructor(maxEntries = 2500) {
    this.maxEntries = maxEntries;
  }

  private get restUrl(): string {
    return (process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
  }

  private get restToken(): string {
    return (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  }

  get isRemoteConfigured(): boolean {
    return Boolean(this.restUrl && this.restToken);
  }

  private get isRemoteAvailable(): boolean {
    if (!this.isRemoteConfigured) return false;
    if (this.remoteBackoffUntil > Date.now()) return false;
    if (this.remoteBackoffUntil > 0) {
      this.remoteBackoffUntil = 0;
      this.remoteConsecutiveFailures = 0;
    }
    return true;
  }

  private recordRemoteSuccess(): void {
    this.remoteConsecutiveFailures = 0;
    this.remoteBackoffUntil = 0;
  }

  private recordRemoteFailure(): void {
    this.remoteErrors++;
    this.remoteConsecutiveFailures++;
    if (this.remoteConsecutiveFailures >= REMOTE_FAILURE_THRESHOLD) {
      this.remoteBackoffUntil = Date.now() + REMOTE_BACKOFF_MS;
    }
  }

  private evictIfNeeded(): void {
    const now = Date.now();
    for (const [k, entry] of this.memoryStore.entries()) {
      if (entry.expiresAt <= now) {
        this.memoryStore.delete(k);
      }
    }
    if (this.memoryStore.size < this.maxEntries) return;

    // Evict least-recently accessed key (LRU)
    let oldestKey: string | null = null;
    let oldestTs = Infinity;
    for (const [k, entry] of this.memoryStore.entries()) {
      if (entry.lastAccessedAt < oldestTs) {
        oldestTs = entry.lastAccessedAt;
        oldestKey = k;
      }
    }
    if (oldestKey) {
      this.memoryStore.delete(oldestKey);
    }
  }

  private async getWithSource<T>(
    key: string
  ): Promise<{ value: T; source: 'memory-cache' | 'redis-cache' } | null> {
    const now = Date.now();
    const local = this.memoryStore.get(key);
    if (local) {
      if (local.expiresAt > now) {
        local.lastAccessedAt = now;
        this.hits++;
        return { value: local.value as T, source: 'memory-cache' };
      }
      this.memoryStore.delete(key);
    }

    if (this.isRemoteAvailable) {
      try {
        const res = await fetchWithTimeout(
          `${this.restUrl}/get/${encodeURIComponent(key)}`,
          {
            headers: { Authorization: `Bearer ${this.restToken}` },
          },
          2500,
          'Upstash Redis GET'
        );
        if (res.ok) {
          this.recordRemoteSuccess();
          const body = (await res.json()) as { result?: string | null };
          if (body.result !== null && body.result !== undefined) {
            const parsed = JSON.parse(body.result) as T;
            this.memoryStore.set(key, {
              value: parsed,
              expiresAt: now + 30_000,
              lastAccessedAt: now,
            });
            this.hits++;
            return { value: parsed, source: 'redis-cache' };
          }
        } else {
          this.recordRemoteFailure();
        }
      } catch (err) {
        this.recordRemoteFailure();
        logServerWarn('redisCache', 'Upstash Redis GET failed; falling back to local store', err);
      }
    }

    this.misses++;
    return null;
  }

  async get<T>(key: string): Promise<T | null> {
    const hit = await this.getWithSource<T>(key);
    return hit ? hit.value : null;
  }

  async setex<T>(key: string, ttlSeconds: number, value: T): Promise<void> {
    this.evictIfNeeded();
    const safeTtl = Math.max(1, Math.floor(ttlSeconds));
    const now = Date.now();
    this.memoryStore.set(key, {
      value,
      expiresAt: now + safeTtl * 1000,
      lastAccessedAt: now,
    });
    this.writes++;

    if (this.isRemoteAvailable) {
      let serialized = '';
      try {
        serialized = JSON.stringify(value);
      } catch {
        return;
      }
      if (serialized.length > MAX_REMOTE_VALUE_BYTES) {
        logServerWarn('redisCache', `Skipping remote SETEX for oversized key ${key} (${serialized.length} bytes); retained in L1`);
        return;
      }
      try {
        const res = await fetchWithTimeout(
          `${this.restUrl}/setex/${encodeURIComponent(key)}/${safeTtl}`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${this.restToken}`,
              'Content-Type': 'application/json',
            },
            body: serialized,
          },
          2500,
          'Upstash Redis SETEX'
        );
        if (res.ok) this.recordRemoteSuccess();
        else this.recordRemoteFailure();
      } catch (err) {
        this.recordRemoteFailure();
        logServerWarn('redisCache', 'Upstash Redis SETEX failed; local L1 cache retained', err);
      }
    }
  }

  async del(key: string): Promise<void> {
    if (this.memoryStore.delete(key)) {
      this.invalidations++;
    }
    if (this.isRemoteAvailable) {
      try {
        const res = await fetchWithTimeout(
          `${this.restUrl}/del/${encodeURIComponent(key)}`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${this.restToken}` },
          },
          2500,
          'Upstash Redis DEL'
        );
        if (res.ok) this.recordRemoteSuccess();
        else this.recordRemoteFailure();
      } catch (err) {
        this.recordRemoteFailure();
        logServerWarn('redisCache', 'Upstash Redis DEL failed', err);
      }
    }
  }

  async delMany(keys: string[]): Promise<void> {
    const unique = Array.from(new Set(keys.filter(Boolean)));
    if (unique.length === 0) return;
    for (const key of unique) {
      if (this.memoryStore.delete(key)) {
        this.invalidations++;
      }
    }
    if (this.isRemoteAvailable) {
      try {
        const res = await fetchWithTimeout(
          `${this.restUrl}/pipeline`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${this.restToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(unique.map((k) => ['DEL', k])),
          },
          2500,
          'Upstash Redis DEL_MANY'
        );
        if (res.ok) this.recordRemoteSuccess();
        else this.recordRemoteFailure();
      } catch (err) {
        this.recordRemoteFailure();
        logServerWarn('redisCache', 'Upstash Redis DEL_MANY failed', err);
      }
    }
  }

  async invalidatePrefix(prefix: string): Promise<number> {
    let removed = 0;
    for (const key of Array.from(this.memoryStore.keys())) {
      if (key.startsWith(prefix)) {
        this.memoryStore.delete(key);
        removed++;
      }
    }

    if (this.isRemoteAvailable && prefix.length > 0) {
      try {
        let cursor = '0';
        const remoteKeys: string[] = [];
        for (let iter = 0; iter < 5 && remoteKeys.length < 100; iter++) {
          const res = await fetchWithTimeout(
            `${this.restUrl}/pipeline`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${this.restToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify([['SCAN', cursor, 'MATCH', `${prefix}*`, 'COUNT', '50']]),
            },
            2200,
            'Upstash Redis SCAN'
          );
          if (!res.ok) {
            this.recordRemoteFailure();
            break;
          }
          this.recordRemoteSuccess();
          const rows = (await res.json()) as Array<{ result?: [string, string[]] }>;
          const scanResult = rows?.[0]?.result;
          if (!Array.isArray(scanResult) || scanResult.length < 2) break;
          cursor = String(scanResult[0] ?? '0');
          const batch = Array.isArray(scanResult[1]) ? scanResult[1] : [];
          for (const k of batch) {
            if (typeof k === 'string' && remoteKeys.length < 100) {
              remoteKeys.push(k);
            }
          }
          if (cursor === '0') break;
        }
        if (remoteKeys.length > 0) {
          await this.delMany(remoteKeys);
          removed += remoteKeys.length;
        }
      } catch (err) {
        this.recordRemoteFailure();
        logServerWarn('redisCache', 'Upstash Redis prefix invalidation failed', err);
      }
    }

    this.invalidations += removed;
    return removed;
  }

  /**
   * Stampede-protected read-through cache with stale-while-error fallback.
   * Concurrent cache misses for the same key share a single origin load.
   */
  async getOrSetWithStale<T>(
    key: string,
    freshTtlSeconds: number,
    staleTtlSeconds: number,
    loader: () => Promise<T | null>
  ): Promise<CachedFetchResult<T> | null> {
    const freshHit = await this.getWithSource<T>(key);
    if (freshHit) {
      return { data: freshHit.value, source: freshHit.source, stale: false };
    }

    const existingInFlight = this.inFlightLoads.get(key) as Promise<CachedFetchResult<T> | null> | undefined;
    if (existingInFlight) {
      this.coalesced++;
      return existingInFlight;
    }

    const staleKey = `${key}:stale`;
    const loadPromise = (async (): Promise<CachedFetchResult<T> | null> => {
      try {
        const loaded = await loader();
        if (loaded !== null && loaded !== undefined) {
          await Promise.all([
            this.setex(key, freshTtlSeconds, loaded),
            this.setex(staleKey, Math.max(freshTtlSeconds, staleTtlSeconds), loaded),
          ]);
          return { data: loaded, source: 'origin', stale: false };
        }
      } catch (err) {
        logServerWarn('redisCache', `Origin loader failed for key ${key}; checking stale cache`, err);
      }

      const staleHit = await this.getWithSource<T>(staleKey);
      if (staleHit) {
        this.staleServes++;
        return { data: staleHit.value, source: 'stale-fallback', stale: true };
      }
      return null;
    })().finally(() => {
      this.inFlightLoads.delete(key);
    });

    this.inFlightLoads.set(key, loadPromise);
    return loadPromise;
  }

  async pingRemote(): Promise<{ configured: boolean; reachable: boolean; latencyMs: number | null }> {
    if (!this.isRemoteConfigured) {
      return { configured: false, reachable: false, latencyMs: null };
    }
    const start = Date.now();
    try {
      const res = await fetchWithTimeout(
        `${this.restUrl}/ping`,
        { headers: { Authorization: `Bearer ${this.restToken}` } },
        2000,
        'Upstash Redis PING'
      );
      if (!res.ok) {
        return { configured: true, reachable: false, latencyMs: Date.now() - start };
      }
      return { configured: true, reachable: true, latencyMs: Date.now() - start };
    } catch {
      this.remoteErrors++;
      return { configured: true, reachable: false, latencyMs: Date.now() - start };
    }
  }

  /**
   * Distributed fixed-window counter backed by Upstash Redis pipeline (`INCR` + `EXPIRE`),
   * falling back transparently to the bounded in-memory bucket store when Redis is absent.
   */
  async incrementWindow(
    key: string,
    windowSeconds: number
  ): Promise<{ count: number; resetInSeconds: number }> {
    const safeWindow = Math.max(1, Math.floor(windowSeconds));
    const now = Date.now();

    if (this.isRemoteAvailable) {
      try {
        const res = await fetchWithTimeout(
          `${this.restUrl}/pipeline`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${this.restToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify([
              ['INCR', key],
              ['EXPIRE', key, String(safeWindow), 'NX'],
              ['TTL', key],
            ]),
          },
          1800,
          'Upstash Redis RATE_LIMIT'
        );

        if (res.ok) {
          this.recordRemoteSuccess();
          const rows = (await res.json()) as Array<{ result?: number }>;
          const count = Number(rows?.[0]?.result ?? 1);
          const ttl = Number(rows?.[2]?.result ?? safeWindow);
          return {
            count: Number.isFinite(count) ? count : 1,
            resetInSeconds: ttl > 0 ? ttl : safeWindow,
          };
        }
        this.recordRemoteFailure();
      } catch (err) {
        this.recordRemoteFailure();
        logServerWarn('redisCache', 'Upstash Redis rate-limit pipeline failed; using local bucket', err);
      }
    }

    this.evictIfNeeded();
    const existing = this.memoryStore.get(key);
    if (!existing || existing.expiresAt <= now) {
      this.memoryStore.set(key, {
        value: 1,
        expiresAt: now + safeWindow * 1000,
        lastAccessedAt: now,
      });
      return { count: 1, resetInSeconds: safeWindow };
    }

    const nextCount = (typeof existing.value === 'number' ? existing.value : 0) + 1;
    existing.value = nextCount;
    existing.lastAccessedAt = now;
    return {
      count: nextCount,
      resetInSeconds: Math.max(1, Math.ceil((existing.expiresAt - now) / 1000)),
    };
  }

  getTelemetry(): RedisCacheTelemetry {
    const now = Date.now();
    for (const [k, entry] of this.memoryStore.entries()) {
      if (entry.expiresAt <= now) {
        this.memoryStore.delete(k);
      }
    }
    const total = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      writes: this.writes,
      invalidations: this.invalidations,
      coalesced: this.coalesced,
      staleServes: this.staleServes,
      remoteErrors: this.remoteErrors,
      remoteConfigured: this.isRemoteConfigured,
      remoteHealthy: this.isRemoteConfigured ? this.remoteBackoffUntil <= Date.now() : false,
      activeKeys: this.memoryStore.size,
      hitRate: total > 0 ? Number(((this.hits / total) * 100).toFixed(2)) : 0,
    };
  }
}

export const redisCache = new TieredRedisCache(3000);

// Domain-specific Redis Cache Keys & TTLs
export const REDIS_TTL = {
  ADAMIC_ADAR_GRAPH_SECONDS: 180, // 3 minutes TTL for PYMK Adamic-Adar scores
  POST_EMBEDDING_SECONDS: 86_400, // 24 hours TTL for 768-d post vectors
  USER_EMBEDDING_SECONDS: 600, // 10 minutes TTL for user interest vectors
  PUBLIC_FEED_SECONDS: 45, // 45s fresh feed snapshot
  PUBLIC_FEED_STALE_SECONDS: 600, // 10m stale fallback during DB blips
  PUBLIC_ROOMS_SECONDS: 35, // 35s fresh rooms snapshot
  PUBLIC_ROOMS_STALE_SECONDS: 600,
  PUBLIC_PROFILES_SECONDS: 120, // 2m fresh public profiles + follow edges
  PUBLIC_PROFILES_STALE_SECONDS: 900,
  PUBLIC_ANSWERS_SECONDS: 120, // 2m fresh public answers
  PUBLIC_ANSWERS_STALE_SECONDS: 900,
  USERNAME_CHECK_SECONDS: 60, // 60s username availability cache
  LOGIN_EMAIL_MAP_SECONDS: 600, // 10m server-only username -> authEmail cache
  AUTH_CALLER_SECONDS: 60, // 60s hashed bearer-token -> caller cache
};

export const CACHE_KEYS = {
  PUBLIC_FEED_PREFIX: 'pub:feed:v1',
  PUBLIC_ROOMS: 'pub:rooms:v1',
  PUBLIC_PROFILES: 'pub:profiles:v1',
  PUBLIC_ANSWERS: 'pub:answers:v1',
};

export function getPublicFeedCacheKey(limit = 60, beforeCreatedAt?: string): string {
  const safeLimit = Math.min(180, Math.max(30, Math.floor(limit || 60)));
  const cursor = beforeCreatedAt ? beforeCreatedAt.trim().slice(0, 40) : 'head';
  return `${CACHE_KEYS.PUBLIC_FEED_PREFIX}:${safeLimit}:${cursor}`;
}

export function getUsernameAvailabilityKey(username: string): string {
  return `auth:username:${username.trim().toLowerCase()}`;
}

export function getLoginEmailMapKey(username: string): string {
  return `auth:login_email:${username.trim().toLowerCase()}`;
}

export function getAuthCallerCacheKey(tokenHash: string): string {
  return `auth:caller:${tokenHash}`;
}

export function getAdamicAdarCacheKey(userId: string, campusId: string): string {
  const normUser = (userId || 'guest').trim().toLowerCase();
  const normCampus = (campusId || 'all').trim().toLowerCase();
  return `pymk:adamic_adar:${normUser}:${normCampus}`;
}

export function getPostEmbeddingCacheKey(postId: string): string {
  return `vec:post768:${postId}`;
}

export function getPostAiMetaCacheKey(postId: string): string {
  return `ai:postmeta:${postId}`;
}

export function getUserEmbeddingCacheKey(userId: string): string {
  return `vec:user768:${userId}`;
}

/**
 * Invalidates cached Adamic-Adar graph scores when a user follows or unfollows someone
 * so the 2-hop triadic closure matrix reflects the new edge immediately.
 */
export async function invalidateAdamicAdarGraphCache(userId?: string): Promise<number> {
  if (userId) {
    return redisCache.invalidatePrefix(`pymk:adamic_adar:${userId.trim().toLowerCase()}:`);
  }
  return redisCache.invalidatePrefix('pymk:adamic_adar:');
}
