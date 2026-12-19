import { describe, expect, it } from 'bun:test';
import {
  CACHE_KEYS,
  getLoginEmailMapKey,
  getPublicFeedCacheKey,
  getUsernameAvailabilityKey,
  redisCache,
} from '../src/server/redisCache.js';

describe('Redis offload cache layer', () => {
  it('coalesces concurrent cache misses into a single origin query', async () => {
    const key = `test:coalesce:${Date.now()}`;
    let calls = 0;
    const loader = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 30));
      return { posts: [{ id: 'p1' }] };
    };

    const [a, b, c] = await Promise.all([
      redisCache.getOrSetWithStale(key, 30, 120, loader),
      redisCache.getOrSetWithStale(key, 30, 120, loader),
      redisCache.getOrSetWithStale(key, 30, 120, loader),
    ]);

    expect(calls).toBe(1);
    expect(a?.data.posts[0].id).toBe('p1');
    expect(b?.data.posts[0].id).toBe('p1');
    expect(c?.data.posts[0].id).toBe('p1');

    await redisCache.delMany([key, `${key}:stale`]);
  });

  it('serves stale cached snapshot when origin fails or returns null', async () => {
    const key = `test:stale:${Date.now()}`;
    const first = await redisCache.getOrSetWithStale(key, 60, 300, async () => ({
      items: ['cached-ok'],
    }));
    expect(first?.source).toBe('origin');
    expect(first?.stale).toBe(false);

    // Expire only the fresh key to simulate TTL rollover during a DB outage
    await redisCache.del(key);

    const fallback = await redisCache.getOrSetWithStale(key, 60, 300, async () => {
      throw new Error('429 Too many connections');
    });
    expect(fallback?.stale).toBe(true);
    expect(fallback?.source).toBe('stale-fallback');
    expect(fallback?.data.items).toEqual(['cached-ok']);

    await redisCache.delMany([key, `${key}:stale`]);
  });

  it('produces deterministic normalized keys for feed, username, and login caches', () => {
    expect(getPublicFeedCacheKey(60)).toBe(`${CACHE_KEYS.PUBLIC_FEED_PREFIX}:60:head`);
    expect(getPublicFeedCacheKey(999)).toBe(`${CACHE_KEYS.PUBLIC_FEED_PREFIX}:180:head`);
    expect(getUsernameAvailabilityKey('  Alice_01 ')).toBe('auth:username:alice_01');
    expect(getLoginEmailMapKey(' Bob_2 ')).toBe('auth:login_email:bob_2');
  });

  it('reports telemetry including remoteConfigured, remoteHealthy, coalesced, and staleServes', () => {
    const t = redisCache.getTelemetry();
    expect(typeof t.remoteConfigured).toBe('boolean');
    expect(typeof t.remoteHealthy).toBe('boolean');
    expect(typeof t.coalesced).toBe('number');
    expect(typeof t.staleServes).toBe('number');
    expect(typeof t.remoteErrors).toBe('number');
  });
});
