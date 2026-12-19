import { createClient } from '@supabase/supabase-js';
import {
  getServerSupabase,
  hasServiceRoleKey,
} from '../src/server/vectorEdgeListener.js';
import { getServerEnv } from '../src/server/env.js';
import { logServerError, logServerWarn } from '../src/server/logger.js';
import { sanitizeSafeMediaUrl } from '../src/utils/urlSanitizer.js';
import {
  createTimeoutSupabaseFetch,
  isSupabaseConnectivityError as isBackendConnectivityError,
  SELF_PROFILE_COLUMNS,
} from '../src/lib/supabaseResilience.js';
import {
  CACHE_KEYS,
  getLoginEmailMapKey,
  getUsernameAvailabilityKey,
  redisCache,
  REDIS_TTL,
} from '../src/server/redisCache.js';
import {
  anonymousSignupSchema,
  authLoginSchema,
  parseAndValidateBody,
} from './validation.js';
import type { ApiRequest, ApiResponse } from './retentionHandlers.js';

const RESERVED_USERNAMES = new Set([
  'student',
  'anonymous',
  'admin',
  'bopoi',
  'support',
  'moderator',
  'mod',
  'system',
  'root',
  'staff',
  'official',
]);

const USERNAME_REGEX = /^[a-z0-9_]{3,30}$/;
const DEFAULT_AVATAR =
  'char:v1|female|caramel|box-braids|#14111D|hoodie|#5420F5|none|confident|violet-glow|0';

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

function getQueryString(req: ApiRequest, key: string): string {
  const raw = req.query?.[key];
  if (Array.isArray(raw)) return String(raw[0] ?? '').trim();
  return raw !== undefined && raw !== null ? String(raw).trim() : '';
}

async function isAuthRateLimited(
  key: string,
  maxRequests: number,
  windowSeconds = 60
): Promise<{ limited: boolean; retryAfterSeconds: number }> {
  const res = await redisCache.incrementWindow(key, windowSeconds);
  return {
    limited: res.count > maxRequests,
    retryAfterSeconds: res.resetInSeconds,
  };
}

function createEphemeralAuthClient() {
  const env = getServerEnv();
  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) return null;
  return createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      fetch: createTimeoutSupabaseFetch(10_000),
    },
  });
}

async function signInWithSingleRetry(
  authClient: NonNullable<ReturnType<typeof createEphemeralAuthClient>>,
  email: string,
  password: string
) {
  let res = await authClient.auth.signInWithPassword({ email, password });
  const msg = String(res.error?.message || '').toLowerCase();
  const isWrongCreds =
    msg.includes('invalid login credentials') || msg.includes('invalid email or password');
  if (res.error && !isWrongCreds && isBackendConnectivityError(res.error)) {
    await new Promise((r) => setTimeout(r, 350));
    res = await authClient.auth.signInWithPassword({ email, password });
  }
  return res;
}

function sanitizeAvatarValue(rawAvatar: unknown): string {
  if (typeof rawAvatar !== 'string') return DEFAULT_AVATAR;
  const trimmed = rawAvatar.trim();
  if (!trimmed || trimmed.length > 500 || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    return DEFAULT_AVATAR;
  }
  if (trimmed.startsWith('char:v1|') || trimmed.startsWith('bopoi-char:')) {
    return trimmed;
  }
  return (
    sanitizeSafeMediaUrl(trimmed, {
      allowDataImage: true,
      allowDataVideo: false,
      allowRelativeApiMedia: true,
    }) || DEFAULT_AVATAR
  );
}

/**
 * GET /api/auth/check-username?username=...
 * Redis-cached username availability endpoint to keep signup keystrokes off Postgres.
 */
export async function handleCheckUsername(req: ApiRequest, res: ApiResponse) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method && req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }

  const rl = await isAuthRateLimited(`rl:auth:check_username:${getClientIp(req)}`, 45, 60);
  if (rl.limited) {
    res.setHeader('Retry-After', String(rl.retryAfterSeconds));
    res.status(429).json({ ok: false, status: 'unknown', error: 'Too many checks. Please slow down.' });
    return;
  }

  const raw = getQueryString(req, 'username').replace(/^@/, '').toLowerCase();
  if (!raw || raw.length < 3) {
    res.status(200).json({ ok: true, status: 'too-short', available: false });
    return;
  }
  if (!USERNAME_REGEX.test(raw)) {
    res.status(200).json({ ok: true, status: 'invalid', available: false });
    return;
  }
  if (RESERVED_USERNAMES.has(raw)) {
    res.status(200).json({ ok: true, status: 'taken', available: false, source: 'reserved' });
    return;
  }

  const cacheKey = getUsernameAvailabilityKey(raw);
  const cached = await redisCache.get<'taken' | 'available'>(cacheKey);
  if (cached === 'taken' || cached === 'available') {
    res.status(200).json({
      ok: true,
      status: cached,
      available: cached === 'available',
      source: 'redis-cache',
    });
    return;
  }

  // Opportunistically check cached public profile snapshot (zero DB query for known taken names)
  const cachedProfiles = await redisCache.get<{ profiles?: Array<{ username?: string }> }>(
    CACHE_KEYS.PUBLIC_PROFILES
  );
  if (
    cachedProfiles?.profiles?.some(
      (p) => String(p?.username || '').trim().toLowerCase() === raw
    )
  ) {
    await redisCache.setex(cacheKey, REDIS_TTL.USERNAME_CHECK_SECONDS, 'taken');
    res.status(200).json({ ok: true, status: 'taken', available: false, source: 'profiles-cache' });
    return;
  }

  const sb = getServerSupabase();
  if (!sb) {
    res.status(200).json({ ok: true, status: 'available', available: true, source: 'local-only' });
    return;
  }

  try {
    const { data, error } = await sb
      .from('profiles')
      .select('id')
      .ilike('username', raw)
      .limit(1);

    if (error) {
      logServerWarn('auth:check-username', 'Username availability DB query failed', error);
      res.status(503).json({ ok: false, status: 'unknown', unreachable: true });
      return;
    }

    const status: 'taken' | 'available' = Array.isArray(data) && data.length > 0 ? 'taken' : 'available';
    await redisCache.setex(cacheKey, REDIS_TTL.USERNAME_CHECK_SECONDS, status);
    res.status(200).json({
      ok: true,
      status,
      available: status === 'available',
      source: 'origin',
    });
  } catch (err) {
    logServerWarn('auth:check-username', 'Username check threw unexpectedly', err);
    res.status(503).json({ ok: false, status: 'unknown', unreachable: true });
  }
}

/**
 * POST /api/auth/login
 * Server-side login endpoint that caches username -> authEmail strictly server-side
 * in Upstash Redis (preventing email enumeration and eliminating repeat Postgres lookups)
 * and enforces distributed rate limiting per IP + identifier.
 */
export async function handleLogin(req: ApiRequest, res: ApiResponse) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }

  const ipRl = await isAuthRateLimited(`rl:auth:login:ip:${getClientIp(req)}`, 20, 60);
  if (ipRl.limited) {
    res.setHeader('Retry-After', String(ipRl.retryAfterSeconds));
    res.status(429).json({
      ok: false,
      error: 'Too many login attempts. Please wait a minute and try again.',
    });
    return;
  }

  const parsedBody = parseAndValidateBody(req, authLoginSchema);
  if (!parsedBody.ok) {
    res.status(400).json({ ok: false, error: parsedBody.error });
    return;
  }

  const { identifier, password } = parsedBody.data;
  const acctRl = await isAuthRateLimited(`rl:auth:login:id:${identifier}`, 10, 60);
  if (acctRl.limited) {
    res.setHeader('Retry-After', String(acctRl.retryAfterSeconds));
    res.status(429).json({
      ok: false,
      error: 'Too many login attempts for this account. Please wait a minute and try again.',
    });
    return;
  }

  const authClient = createEphemeralAuthClient();
  const sb = getServerSupabase();
  if (!authClient || !sb) {
    res.status(503).json({
      ok: false,
      fallbackToClient: true,
      error: 'Authentication backend unavailable.',
    });
    return;
  }

  try {
    let targetEmail = identifier.includes('@') ? identifier : '';
    let resolvedFromCacheOrProfile = Boolean(targetEmail);
    let resolvedFromEmailCache = false;
    let preloadedProfile: any = null;

    if (!targetEmail) {
      const emailMapKey = getLoginEmailMapKey(identifier);
      const cachedEmail = await redisCache.get<string>(emailMapKey);
      if (cachedEmail && cachedEmail.includes('@')) {
        targetEmail = cachedEmail.trim().toLowerCase();
        resolvedFromCacheOrProfile = true;
        resolvedFromEmailCache = true;
      } else {
        try {
          const rpcRes = await sb.rpc('resolve_login_email', { p_username: identifier });
          if (!rpcRes.error && typeof rpcRes.data === 'string' && rpcRes.data.includes('@')) {
            targetEmail = rpcRes.data.trim().toLowerCase();
            resolvedFromCacheOrProfile = true;
            await redisCache.setex(emailMapKey, REDIS_TTL.LOGIN_EMAIL_MAP_SECONDS, targetEmail);
          } else if (rpcRes.error && isBackendConnectivityError(rpcRes.error)) {
            const isPoolBusy =
              String(rpcRes.error.message || '').toLowerCase().includes('too many') ||
              (rpcRes.error as any)?.status === 429;
            res.status(503).json({
              ok: false,
              unreachable: true,
              error: isPoolBusy
                ? 'Database is temporarily busy (too many active connections). Please wait a few seconds and try again.'
                : 'Authentication server is temporarily unreachable (database connection timed out). Please try again shortly.',
            });
            return;
          }
        } catch (err) {
          if (isBackendConnectivityError(err)) {
            res.status(503).json({
              ok: false,
              unreachable: true,
              error: 'Authentication server is temporarily unreachable. Please try again shortly.',
            });
            return;
          }
          logServerWarn('auth:login', 'resolve_login_email RPC failed; falling back to profiles query', err);
        }

        if (!targetEmail && USERNAME_REGEX.test(identifier)) {
          const { data: lookupRows, error: lookupErr } = await sb
            .from('profiles')
            .select('id, username, email')
            .ilike('username', identifier)
            .limit(1);

          if (lookupErr && isBackendConnectivityError(lookupErr)) {
            const isPoolBusy =
              String(lookupErr.message || '').toLowerCase().includes('too many') ||
              (lookupErr as any)?.status === 429;
            res.status(503).json({
              ok: false,
              unreachable: true,
              error: isPoolBusy
                ? 'Database is temporarily busy (too many active connections). Please wait a few seconds and try again.'
                : 'Authentication server is temporarily unreachable (database connection timed out). Please try again shortly.',
            });
            return;
          }

          const row = Array.isArray(lookupRows) ? lookupRows[0] : null;
          if (row?.email && String(row.email).includes('@')) {
            targetEmail = String(row.email).trim().toLowerCase();
            resolvedFromCacheOrProfile = true;
            await redisCache.setex(emailMapKey, REDIS_TTL.LOGIN_EMAIL_MAP_SECONDS, targetEmail);
          }
        }
      }
    }

    if (!targetEmail) {
      targetEmail = `${identifier}@anon.bopoi.app`;
    }

    let signInRes = await signInWithSingleRetry(authClient, targetEmail, password);

    // If cached email mapping went stale (e.g. user updated recovery email), clear & re-resolve once
    if (
      resolvedFromEmailCache &&
      (signInRes.error || !signInRes.data?.user || !signInRes.data?.session) &&
      String(signInRes.error?.message || '').toLowerCase().includes('invalid login credentials')
    ) {
      await redisCache.del(getLoginEmailMapKey(identifier));
      if (USERNAME_REGEX.test(identifier)) {
        const { data: freshRows } = await sb
          .from('profiles')
          .select('email')
          .ilike('username', identifier)
          .limit(1);
        const freshEmail = Array.isArray(freshRows) && freshRows[0]?.email
          ? String(freshRows[0].email).trim().toLowerCase()
          : '';
        if (freshEmail && freshEmail.includes('@') && freshEmail !== targetEmail) {
          targetEmail = freshEmail;
          signInRes = await signInWithSingleRetry(authClient, targetEmail, password);
          if (!signInRes.error && signInRes.data?.user && signInRes.data?.session) {
            await redisCache.setex(
              getLoginEmailMapKey(identifier),
              REDIS_TTL.LOGIN_EMAIL_MAP_SECONDS,
              targetEmail
            );
          }
        }
      }
    }

    if (
      (signInRes.error || !signInRes.data?.user || !signInRes.data?.session) &&
      !identifier.includes('@') &&
      !resolvedFromCacheOrProfile &&
      targetEmail === `${identifier}@anon.bopoi.app` &&
      String(signInRes.error?.message || '').toLowerCase().includes('invalid login credentials')
    ) {
      const legacyEmail = `${identifier}@bopoi.edu.ng`;
      const legacyRes = await signInWithSingleRetry(authClient, legacyEmail, password);
      if (!legacyRes.error && legacyRes.data?.user && legacyRes.data?.session) {
        signInRes = legacyRes;
        targetEmail = legacyEmail;
      }
    }

    if (signInRes.error || !signInRes.data?.user || !signInRes.data?.session) {
      if (isBackendConnectivityError(signInRes.error)) {
        const isPoolBusy =
          String(signInRes.error?.message || '').toLowerCase().includes('too many') ||
          (signInRes.error as any)?.status === 429;
        res.status(503).json({
          ok: false,
          unreachable: true,
          error: isPoolBusy
            ? 'Database is temporarily busy (too many active connections). Please wait a few seconds and try again.'
            : 'Authentication server is temporarily unreachable (database connection timed out). Please try again shortly.',
        });
        return;
      }
      res.status(401).json({
        ok: false,
        error: 'Incorrect username/email or password. Please try again.',
      });
      return;
    }

    const userId = signInRes.data.user.id;
    try {
      const { data: profileRows } = await sb
        .from('profiles')
        .select(SELF_PROFILE_COLUMNS)
        .eq('id', userId)
        .limit(1);
      preloadedProfile = Array.isArray(profileRows) ? profileRows[0] : null;
      if (preloadedProfile?.username) {
        const normU = String(preloadedProfile.username).trim().toLowerCase();
        await Promise.all([
          redisCache.setex(getLoginEmailMapKey(normU), REDIS_TTL.LOGIN_EMAIL_MAP_SECONDS, targetEmail),
          redisCache.setex(getUsernameAvailabilityKey(normU), REDIS_TTL.USERNAME_CHECK_SECONDS, 'taken'),
        ]);
      }
    } catch (err) {
      logServerWarn('auth:login', 'Post-login profile fetch failed', err);
    }

    const { session, user } = signInRes.data;
    res.status(200).json({
      ok: true,
      session: {
        access_token: session.access_token,
        refresh_token: session.refresh_token,
        expires_at: session.expires_at,
        expires_in: session.expires_in,
        token_type: session.token_type,
      },
      user: {
        id: user.id,
        email: user.email,
        user_metadata: user.user_metadata,
      },
      profile: preloadedProfile,
    });
  } catch (err) {
    logServerError('auth:login', 'Unhandled login error', err);
    res.status(500).json({
      ok: false,
      error: 'Unable to sign in right now. Please try again.',
    });
  }
}

/**
 * POST /api/auth/signup
 * Provisions an email-free Bopoi account on Supabase Auth without sending
 * confirmation or bounce emails, using a server-controlled synthetic domain
 * and SUPABASE_SERVICE_ROLE_KEY strictly on the server.
 */
export async function handleAnonymousSignup(req: ApiRequest, res: ApiResponse) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }

  const rl = await isAuthRateLimited(`rl:auth:signup:${getClientIp(req)}`, 15, 60);
  if (rl.limited) {
    res.setHeader('Retry-After', String(rl.retryAfterSeconds));
    res.status(429).json({
      ok: false,
      error: 'Too many signup attempts. Please wait a minute and try again.',
    });
    return;
  }

  if (!hasServiceRoleKey()) {
    res.status(503).json({
      ok: false,
      fallbackToClient: true,
      error: 'Server-side email-free signup is not configured.',
    });
    return;
  }

  const sb = getServerSupabase();
  if (!sb) {
    res.status(503).json({
      ok: false,
      fallbackToClient: true,
      error: 'Authentication backend unavailable.',
    });
    return;
  }

  try {
    getServerEnv();
    const parsedBody = parseAndValidateBody(req, anonymousSignupSchema);
    if (!parsedBody.ok) {
      res.status(400).json({ ok: false, error: parsedBody.error });
      return;
    }

    const body = parsedBody.data;
    if (typeof body.email === 'string' && body.email.trim().length > 0) {
      res.status(400).json({
        ok: false,
        error: 'Accounts with a recovery email must register through standard verification.',
      });
      return;
    }

    const rawUsername = body.username;
    if (RESERVED_USERNAMES.has(rawUsername)) {
      res.status(400).json({
        ok: false,
        error: 'This username is reserved. Please pick another one.',
      });
      return;
    }

    const rawDisplayName = body.displayName;
    const password = body.password;

    const cleanCampus =
      typeof body.campus === 'string' && body.campus.trim()
        ? body.campus.trim().slice(0, 80)
        : 'Chrisland University';

    const cleanBio =
      typeof body.bio === 'string' && body.bio.trim()
        ? body.bio.trim().slice(0, 240)
        : `Campus student at ${cleanCampus}`;

    const safeAvatar = sanitizeAvatarValue(body.avatarUrl);
    const syntheticEmail = `${rawUsername}@anon.bopoi.app`;

    // Fast-path check against Redis before touching Postgres
    const cachedAvailability = await redisCache.get<'taken' | 'available'>(
      getUsernameAvailabilityKey(rawUsername)
    );
    if (cachedAvailability === 'taken') {
      res.status(409).json({
        ok: false,
        error: `@${rawUsername} is already taken. Please choose another username.`,
      });
      return;
    }

    // Single query instead of 2 parallel queries to reduce DB connection load.
    // Safe: rawUsername is strictly Zod-validated against /^[a-z0-9_]{3,30}$/.
    const { data: existingMatches, error: lookupErr } = await sb
      .from('profiles')
      .select('id')
      .or(`username.ilike.${rawUsername},email.ilike.${syntheticEmail}`)
      .limit(1);

    if (lookupErr) {
      if (isBackendConnectivityError(lookupErr)) {
        const isPoolBusy =
          String(lookupErr.message || '').toLowerCase().includes('too many') ||
          (lookupErr as any)?.status === 429;
        logServerWarn('auth:signup', 'Supabase unreachable during pre-signup username check', lookupErr);
        res.status(503).json({
          ok: false,
          unreachable: true,
          error: isPoolBusy
            ? 'Database is temporarily busy (too many active connections). Please wait a few seconds and try again.'
            : 'Authentication server is temporarily unreachable (database connection timed out). Please try again shortly.',
        });
        return;
      }
      logServerWarn('auth:signup', 'Pre-signup profile lookup failed', lookupErr);
    }

    if (Array.isArray(existingMatches) && existingMatches.length > 0) {
      await redisCache.setex(
        getUsernameAvailabilityKey(rawUsername),
        REDIS_TTL.USERNAME_CHECK_SECONDS,
        'taken'
      );
      res.status(409).json({
        ok: false,
        error: `@${rawUsername} is already taken. Please choose another username.`,
      });
      return;
    }

    const { data: created, error: createErr } = await sb.auth.admin.createUser({
      email: syntheticEmail,
      password,
      email_confirm: true,
      user_metadata: {
        username: rawUsername,
        display_name: rawDisplayName,
        avatar_url: safeAvatar,
        campus: cleanCampus,
        bio: cleanBio,
        onboarding_completed: false,
        email_optional: true,
      },
    });

    if (createErr || !created?.user?.id) {
      if (isBackendConnectivityError(createErr)) {
        const isPoolBusy =
          String(createErr?.message || '').toLowerCase().includes('too many') ||
          (createErr as any)?.status === 429;
        logServerWarn('auth:signup', 'Supabase unreachable during admin.createUser', createErr);
        res.status(503).json({
          ok: false,
          unreachable: true,
          error: isPoolBusy
            ? 'Database is temporarily busy (too many active connections). Please wait a few seconds and try again.'
            : 'Authentication server is temporarily unreachable (database connection timed out). Please try again shortly.',
        });
        return;
      }
      const msg = (createErr?.message || '').toLowerCase();
      if (msg.includes('already') || msg.includes('exists') || msg.includes('duplicate')) {
        await redisCache.setex(
          getUsernameAvailabilityKey(rawUsername),
          REDIS_TTL.USERNAME_CHECK_SECONDS,
          'taken'
        );
        res.status(409).json({
          ok: false,
          error: `@${rawUsername} is already taken. Please choose another username.`,
        });
        return;
      }
      logServerWarn('auth:signup', 'Supabase admin.createUser rejected signup', createErr);
      res.status(400).json({
        ok: false,
        error: 'Unable to create account right now. Please check your username and password.',
      });
      return;
    }

    const userId = created.user.id;

    try {
      await sb.from('profiles').upsert(
        {
          id: userId,
          username: rawUsername,
          display_name: rawDisplayName,
          email: syntheticEmail,
          avatar_url: safeAvatar,
          bio: cleanBio,
          campus: cleanCampus,
          custom_prompt: "There's something you've been wanting to ask...",
          link_active: true,
          onboarding_completed: false,
          role: 'student',
          is_admin: false,
          is_verified: false,
          is_creator: false,
        },
        { onConflict: 'id' }
      );
      await sb
        .from('user_safety_settings')
        .upsert({ user_id: userId }, { onConflict: 'user_id' });
    } catch (profileErr) {
      logServerWarn('auth:signup', 'Non-fatal profile post-upsert fallback after createUser', profileErr, {
        userId,
      });
    }

    // Warm Redis auth caches without wiping PUBLIC_PROFILES on every signup
    // (avoids thundering-herd Postgres profile reloads during launch spikes).
    await Promise.all([
      redisCache.setex(
        getUsernameAvailabilityKey(rawUsername),
        REDIS_TTL.USERNAME_CHECK_SECONDS * 5,
        'taken'
      ),
      redisCache.setex(
        getLoginEmailMapKey(rawUsername),
        REDIS_TTL.LOGIN_EMAIL_MAP_SECONDS,
        syntheticEmail
      ),
    ]);

    // Issue session right on the server so signup completes in 1 round-trip
    // (avoids stranded accounts where createUser succeeded but client signIn dropped).
    let issuedSession: {
      access_token: string;
      refresh_token: string;
      expires_at?: number;
      expires_in?: number;
      token_type?: string;
    } | null = null;
    try {
      const authClient = createEphemeralAuthClient();
      if (authClient) {
        const signInRes = await signInWithSingleRetry(authClient, syntheticEmail, password);
        if (!signInRes.error && signInRes.data?.session?.access_token && signInRes.data?.session?.refresh_token) {
          issuedSession = {
            access_token: signInRes.data.session.access_token,
            refresh_token: signInRes.data.session.refresh_token,
            expires_at: signInRes.data.session.expires_at,
            expires_in: signInRes.data.session.expires_in,
            token_type: signInRes.data.session.token_type,
          };
        }
      }
    } catch (signInErr) {
      logServerWarn('auth:signup', 'Server post-signup signIn skipped; client will complete session', signInErr, {
        userId,
      });
    }

    res.status(201).json({
      ok: true,
      userId,
      authEmail: syntheticEmail,
      ...(issuedSession ? { session: issuedSession, user: created.user } : {}),
    });
  } catch (err) {
    logServerError('auth:signup', 'Unhandled error during email-free signup', err);
    res.status(500).json({
      ok: false,
      error: 'Unable to register account right now. Please try again.',
    });
  }
}
