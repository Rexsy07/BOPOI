import {
  getServerSupabase,
  hasServiceRoleKey,
} from '../src/server/vectorEdgeListener.js';
import { getServerEnv } from '../src/server/env.js';
import { logServerError, logServerWarn } from '../src/server/logger.js';
import { sanitizeSafeMediaUrl } from '../src/utils/urlSanitizer.js';
import { isSupabaseConnectivityError as isBackendConnectivityError } from '../src/lib/supabaseResilience.js';
import { anonymousSignupSchema, parseAndValidateBody } from './validation.js';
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

const signupRateBuckets = new Map<string, { count: number; resetAt: number }>();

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

function isSignupRateLimited(req: ApiRequest, maxRequests = 15, windowMs = 60_000): boolean {
  const now = Date.now();
  if (signupRateBuckets.size > 2000) {
    for (const [k, v] of signupRateBuckets.entries()) {
      if (v.resetAt <= now) signupRateBuckets.delete(k);
    }
  }
  const key = `${getClientIp(req)}:auth:signup`;
  const existing = signupRateBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    signupRateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  if (existing.count >= maxRequests) {
    return true;
  }
  existing.count += 1;
  return false;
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

  if (isSignupRateLimited(req)) {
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

    // Single query instead of 2 parallel queries to reduce DB connection load.
    // Safe: rawUsername is strictly Zod-validated against /^[a-z0-9_]{3,30}$/.
    const { data: existingMatches, error: lookupErr } = await sb
      .from('profiles')
      .select('id')
      .or(`username.ilike.${rawUsername},email.ilike.${syntheticEmail}`)
      .limit(1);

    if (lookupErr) {
      if (isBackendConnectivityError(lookupErr)) {
        const isPoolBusy = String(lookupErr.message || '').toLowerCase().includes('too many') || (lookupErr as any)?.status === 429;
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
        const isPoolBusy = String(createErr?.message || '').toLowerCase().includes('too many') || (createErr as any)?.status === 429;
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

    res.status(201).json({
      ok: true,
      userId,
      authEmail: syntheticEmail,
    });
  } catch (err) {
    logServerError('auth:signup', 'Unhandled error during email-free signup', err);
    res.status(500).json({
      ok: false,
      error: 'Unable to register account right now. Please try again.',
    });
  }
}
