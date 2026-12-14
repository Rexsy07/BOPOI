import type { NextFunction, Request, Response } from 'express';
import { logServerWarn } from '../src/server/logger.js';
import type { ApiRequest, ApiResponse } from './retentionHandlers.js';

const DEV_LOCAL_ORIGIN_REGEX = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d{1,5})?$/i;
const VERCEL_PREVIEW_ORIGIN_REGEX = /^https:\/\/bopoi(?:-[a-z0-9-]+)?\.vercel\.app$/i;
const AISTUDIO_PREVIEW_ORIGIN_REGEX = /^https:\/\/ais-(?:dev|pre)-[a-z0-9-]+\.[a-z0-9-]+\.run\.app$/i;

export function buildProductionCsp(extraConnectOrigin?: string): string {
  const connectSources = [
    "'self'",
    'https://*.supabase.co',
    'wss://*.supabase.co',
    'https://api.klipy.com',
  ];
  if (extraConnectOrigin) {
    const clean = normalizeOrigin(extraConnectOrigin);
    if (clean) {
      connectSources.push(clean);
      connectSources.push(clean.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:'));
    }
  }
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https:",
    "media-src 'self' data: blob: https:",
    `connect-src ${Array.from(new Set(connectSources)).join(' ')}`,
    "worker-src 'self' blob:",
    'upgrade-insecure-requests',
  ].join('; ');
}

export const PRODUCTION_CSP_DIRECTIVES = buildProductionCsp();

function readSingleHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string {
  if (!headers) return '';
  const val = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(val)) return String(val[0] ?? '').trim();
  return typeof val === 'string' ? val.trim() : '';
}

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch (err) {
    logServerWarn('security.origin', 'Rejected malformed Origin header value', err);
    return null;
  }
}

export function getAllowedOriginsSet(): Set<string> {
  const allowed = new Set<string>(['https://bopoi.vercel.app']);

  const addCandidate = (raw?: string) => {
    if (!raw) return;
    for (const part of raw.split(',')) {
      const normalized = normalizeOrigin(part);
      if (normalized) allowed.add(normalized);
    }
  };

  addCandidate(process.env.ALLOWED_ORIGINS);
  addCandidate(process.env.APP_URL);
  addCandidate(process.env.VITE_APP_URL);

  const vercelUrl = (process.env.VERCEL_URL || '').trim();
  if (vercelUrl) {
    addCandidate(vercelUrl.startsWith('http') ? vercelUrl : `https://${vercelUrl}`);
  }

  return allowed;
}

export function isOriginAllowed(
  originHeader: string,
  hostHeader?: string,
  protoHeader?: string
): boolean {
  const normalizedOrigin = normalizeOrigin(originHeader);
  if (!normalizedOrigin) return false;

  if (hostHeader) {
    const cleanHost = hostHeader.split(',')[0].trim().toLowerCase();
    const cleanProto = protoHeader?.split(',')[0].trim().toLowerCase();
    if (
      normalizedOrigin === `https://${cleanHost}` ||
      normalizedOrigin === `http://${cleanHost}` ||
      (cleanProto && normalizedOrigin === `${cleanProto}://${cleanHost}`)
    ) {
      return true;
    }
  }

  if (getAllowedOriginsSet().has(normalizedOrigin)) {
    return true;
  }

  if (VERCEL_PREVIEW_ORIGIN_REGEX.test(normalizedOrigin)) {
    return true;
  }

  if (process.env.NODE_ENV !== 'production') {
    if (
      DEV_LOCAL_ORIGIN_REGEX.test(normalizedOrigin) ||
      AISTUDIO_PREVIEW_ORIGIN_REGEX.test(normalizedOrigin)
    ) {
      return true;
    }
  }

  return false;
}

export interface ApiSecurityOptions {
  allowMethods?: string;
  cacheControl?: string;
  allowCrossOriginResource?: boolean;
}

/**
 * Applies strict security headers and Origin/CORS enforcement to API routes
 * across both Express and Vercel Serverless functions.
 * Returns `true` if the response was already completed (OPTIONS preflight or 403 CORS reject).
 */
export function enforceApiSecurity(
  req: Pick<ApiRequest, 'method' | 'headers'>,
  res: Pick<ApiResponse, 'setHeader' | 'status'> & { end?: () => void },
  options: ApiSecurityOptions = {}
): boolean {
  const allowMethods = options.allowMethods || 'GET, POST, OPTIONS';
  const headers = req.headers as Record<string, string | string[] | undefined>;
  const proto = readSingleHeader(headers, 'x-forwarded-proto');
  const host = readSingleHeader(headers, 'x-forwarded-host') || readSingleHeader(headers, 'host');
  const origin = readSingleHeader(headers, 'origin');

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Cross-Origin-Resource-Policy',
    options.allowCrossOriginResource ? 'cross-origin' : 'same-origin'
  );
  res.setHeader('Vary', 'Origin');

  if (options.cacheControl) {
    res.setHeader('Cache-Control', options.cacheControl);
  }

  if (proto === 'https' || process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  }

  if (origin) {
    if (!isOriginAllowed(origin, host, proto)) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(403).json({
        ok: false,
        code: 'CORS_ORIGIN_FORBIDDEN',
        error: 'Origin not allowed by CORS policy.',
      });
      return true;
    }

    const safeOrigin = normalizeOrigin(origin)!;
    res.setHeader('Access-Control-Allow-Origin', safeOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', allowMethods);
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Bopoi-Webhook-Secret'
    );
    res.setHeader('Access-Control-Max-Age', '600');
  }

  if ((req.method || '').toUpperCase() === 'OPTIONS') {
    res.setHeader('Allow', allowMethods);
    const out = res.status(204);
    if (typeof out.end === 'function') {
      out.end();
    } else if (typeof res.end === 'function') {
      res.end();
    } else {
      out.json({ ok: true });
    }
    return true;
  }

  return false;
}

export function createExpressApiSecurityMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const isMediaGet = req.method === 'GET' && req.path.startsWith('/rooms/media/');
    const isGifGet = req.method === 'GET' && req.path.startsWith('/gifs/');

    const handled = enforceApiSecurity(
      req,
      res,
      {
        allowMethods: 'GET, POST, OPTIONS',
        cacheControl: isMediaGet || isGifGet ? undefined : 'no-store, private',
        allowCrossOriginResource: isMediaGet,
      }
    );

    if (!handled) {
      next();
    }
  };
}
