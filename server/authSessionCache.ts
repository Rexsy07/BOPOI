import crypto from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  getAuthCallerCacheKey,
  redisCache,
  REDIS_TTL,
} from '../src/server/redisCache.js';
import { logServerWarn } from '../src/server/logger.js';

export interface CachedAuthenticatedCaller {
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

function hashBearerToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Verifies a Supabase bearer token with a short-lived (60s) Redis cache keyed
 * strictly by the token's SHA-256 hash so raw JWTs and emails are never cached.
 */
export async function authenticateBearerWithCache(
  token: string | undefined,
  sb: SupabaseClient | null
): Promise<CachedAuthenticatedCaller | null> {
  if (!sb || !token || token.length > 8192) return null;

  const cacheKey = getAuthCallerCacheKey(hashBearerToken(token));
  try {
    const cached = await redisCache.get<CachedAuthenticatedCaller>(cacheKey);
    if (cached && cached.user?.id) {
      return cached;
    }
  } catch (err) {
    logServerWarn('auth:cache', 'Bearer auth cache read failed; verifying with origin', err);
  }

  try {
    const { data, error } = await sb.auth.getUser(token);
    if (error || !data?.user?.id) return null;

    const { data: profile } = await sb
      .from('profiles')
      .select('id, username, role, is_admin, is_suspended')
      .eq('id', data.user.id)
      .maybeSingle();

    const caller: CachedAuthenticatedCaller = {
      user: { id: data.user.id },
      profile: profile || null,
      isAdmin: Boolean(profile?.is_admin || profile?.role === 'admin'),
      isSuspended: Boolean(profile?.is_suspended),
    };

    await redisCache.setex(cacheKey, REDIS_TTL.AUTH_CALLER_SECONDS, caller);
    return caller;
  } catch (err) {
    logServerWarn('auth:cache', 'Bearer token verification failed', err);
    return null;
  }
}

export async function invalidateCachedBearerToken(token: string | undefined): Promise<void> {
  if (!token || token.length > 8192) return;
  await redisCache.del(getAuthCallerCacheKey(hashBearerToken(token)));
}
