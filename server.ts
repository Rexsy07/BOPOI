import 'dotenv/config';
import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  startSupabaseVectorEdgeSubscription,
  getServerSupabase,
} from './src/server/vectorEdgeListener.ts';
import {
  handleVectorListener,
  handlePymk,
  handleInvalidateGraph,
  handleUserEmbedding,
  handleFeedCandidates,
  handleRetentionTelemetry,
} from './server/retentionHandlers.ts';
import {
  handleAnonymousSignup,
  handleCheckUsername,
  handleLogin,
} from './server/authHandlers.ts';
import {
  handleCachedFeed,
  handleCachedRooms,
  handleCachedProfiles,
  handleCachedAnswers,
  handleCacheInvalidate,
} from './server/cacheHandlers.ts';
import { authenticateBearerWithCache } from './server/authSessionCache.ts';
import { CACHE_KEYS, redisCache } from './src/server/redisCache.ts';
import { fetchKlipyCatalog } from './server/klipy.ts';
import { sanitizeSafeMediaUrl, sanitizeHexColor } from './src/utils/urlSanitizer.ts';
import { StartupEnvError, validateServerEnv } from './src/server/env.ts';
import { logServerError, logServerInfo, logServerWarn } from './src/server/logger.ts';
import { buildProductionCsp, createExpressApiSecurityMiddleware } from './server/security.ts';
import {
  gifQuerySchema,
  parseAndValidateBody,
  reportCreateSchema,
  reportMessageSchema,
  reportReadSchema,
  reportResolveSchema,
  reportsGetQuerySchema,
  roomSendMessageSchema,
  roomSyncIconSchema,
  roomUploadMediaSchema,
  validateQueryParams,
} from './server/validation.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOM_MEDIA_DIR = path.resolve('/tmp/bopoi-room-media');
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_USERNAME_REGEX = /^[a-zA-Z0-9_]{1,40}$/;
let processHandlersBound = false;

try {
  if (!fs.existsSync(ROOM_MEDIA_DIR)) {
    fs.mkdirSync(ROOM_MEDIA_DIR, { recursive: true });
  }
} catch (err) {
  logServerWarn('server', 'Unable to initialize room media directory', err);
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

async function authenticateRequest(
  req: express.Request,
  sb: SupabaseClient | null
): Promise<AuthenticatedCaller | null> {
  if (!sb) return null;
  const authHeader = String(req.headers.authorization || '').trim();
  if (!authHeader.toLowerCase().startsWith('bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token || token.length > 8192) return null;
  return authenticateBearerWithCache(token, sb);
}

function isAllowedUploadMagicBytes(buf: Buffer, mime: string): boolean {
  if (!buf || buf.length < 4) return false;
  const headText = buf.subarray(0, 256).toString('utf8').toLowerCase().trimStart();
  if (
    headText.startsWith('<svg') ||
    headText.startsWith('<?xml') ||
    headText.startsWith('<!doctype') ||
    headText.startsWith('<html') ||
    headText.includes('<script')
  ) {
    return false;
  }

  switch (mime) {
    case 'image/jpeg':
    case 'image/jpg':
      return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case 'image/png':
      return (
        buf.length >= 8 &&
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47
      );
    case 'image/gif':
      return (
        buf.length >= 6 &&
        (buf.subarray(0, 6).toString('ascii') === 'GIF87a' ||
          buf.subarray(0, 6).toString('ascii') === 'GIF89a')
      );
    case 'image/webp':
      return (
        buf.length >= 12 &&
        buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buf.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    case 'image/avif':
      return buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp';
    case 'video/mp4':
    case 'video/quicktime':
    case 'video/x-m4v':
    case 'video/3gpp': {
      if (buf.length < 12) return false;
      const box = buf.subarray(4, 8).toString('ascii');
      return ['ftyp', 'moov', 'mdat', 'wide', 'free'].includes(box);
    }
    case 'video/webm':
      return buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
    case 'video/ogg':
      return buf.subarray(0, 4).toString('ascii') === 'OggS';
    default:
      return false;
  }
}

function sanitizeRoomIconPayload(iconEmoji: string, iconBg?: string): {
  iconEmoji: string;
  iconBg: string;
} | null {
  const rawEmoji = String(iconEmoji || '').trim();
  if (!rawEmoji || rawEmoji.length > 250000) return null;
  if (/[\u0000-\u001F\u007F]/.test(rawEmoji)) return null;

  let cleanEmoji = rawEmoji;
  if (
    rawEmoji.startsWith('img:') ||
    rawEmoji.startsWith('data:') ||
    rawEmoji.startsWith('http://') ||
    rawEmoji.startsWith('https://') ||
    rawEmoji.startsWith('//')
  ) {
    const candidate = rawEmoji.startsWith('img:') ? rawEmoji.slice(4) : rawEmoji;
    const safeUrl = sanitizeSafeMediaUrl(candidate, {
      allowDataImage: true,
      allowDataVideo: false,
      allowRelativeApiMedia: true,
    });
    if (!safeUrl) return null;
    cleanEmoji = `img:${safeUrl}`;
  } else if (
    !/^(svg:[a-zA-Z0-9_-]{1,40}|mono:[a-zA-Z0-9]{1,4}|emoji:.{1,16})$/.test(rawEmoji) &&
    rawEmoji.length > 16
  ) {
    return null;
  }

  const rawBg = String(iconBg || '#5420F5').trim();
  let cleanBg = '#5420F5';
  if (/^badge:v1\|(gradient|solid)\|[a-zA-Z0-9#_-]{1,32}\|[a-z]{1,16}\|[a-z]{1,16}\|#[0-9a-fA-F]{6}$/.test(rawBg)) {
    cleanBg = rawBg;
  } else {
    cleanBg = sanitizeHexColor(rawBg, '#5420F5');
  }

  return { iconEmoji: cleanEmoji, iconBg: cleanBg };
}

function createRateLimiter(windowMs: number, maxRequests: number) {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of buckets.entries()) {
      if (v.resetAt <= now) buckets.delete(k);
    }
  }, 5 * 60_000);
  if (typeof timer.unref === 'function') timer.unref();

  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${ip}:${req.baseUrl || req.path}`;
    const now = Date.now();
    const existing = buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }
    if (existing.count >= maxRequests) {
      res.status(429).json({ ok: false, error: 'Too many requests. Please slow down.' });
      return;
    }
    existing.count += 1;
    next();
  };
}

async function startServer() {
  if (!processHandlersBound) {
    processHandlersBound = true;
    process.on('unhandledRejection', (reason) => {
      logServerError('process', 'Unhandled promise rejection captured', reason);
    });
    process.on('uncaughtException', (err) => {
      logServerError('process', 'Uncaught exception captured', err);
    });
  }

  let env;
  try {
    env = validateServerEnv();
  } catch (err) {
    if (err instanceof StartupEnvError) {
      logServerError('env', err.message, err);
    } else {
      logServerError('env', 'Unexpected error during environment validation', err);
    }
    throw err;
  }

  const app = express();
  const PORT = env.PORT;
  const isProd = process.env.NODE_ENV === 'production';
  const productionCsp = buildProductionCsp(env.SUPABASE_URL);

  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), interest-cohort=()');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    if (req.secure || req.headers['x-forwarded-proto'] === 'https' || isProd) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
    }
    if (isProd && !req.path.startsWith('/api/')) {
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      res.setHeader('Content-Security-Policy', productionCsp);
    }
    next();
  });

  const standardApiLimiter = createRateLimiter(60_000, 120);
  const strictApiLimiter = createRateLimiter(60_000, 30);
  const uploadJsonMiddleware = express.json({ limit: '35mb' });

  app.use('/api', createExpressApiSecurityMiddleware());
  app.use('/api', standardApiLimiter);
  app.use(express.json({ limit: '1mb' }));

  // Start background Supabase Realtime Edge Listener for automatic post vectorization
  startSupabaseVectorEdgeSubscription();

  // ==========================================================================
  // 0. EMAIL-FREE ANONYMOUS ACCOUNT SIGNUP, LOGIN & USERNAME CHECK ENDPOINTS
  // ==========================================================================
  app.post('/api/auth/signup', strictApiLimiter, (req, res) => {
    void handleAnonymousSignup(req, res);
  });

  app.post('/api/auth/login', strictApiLimiter, (req, res) => {
    void handleLogin(req, res);
  });

  app.get('/api/auth/check-username', (req, res) => {
    void handleCheckUsername(req, res);
  });

  // ==========================================================================
  // 0B. UPSTASH REDIS READ-THROUGH CACHE ENDPOINTS (FEED, ROOMS, PROFILES, ANSWERS)
  // ==========================================================================
  app.get('/api/cache/feed', (req, res) => {
    void handleCachedFeed(req, res);
  });

  app.get('/api/cache/rooms', (req, res) => {
    void handleCachedRooms(req, res);
  });

  app.get('/api/cache/profiles', (req, res) => {
    void handleCachedProfiles(req, res);
  });

  app.get('/api/cache/answers', (req, res) => {
    void handleCachedAnswers(req, res);
  });

  app.post('/api/cache/invalidate', strictApiLimiter, (req, res) => {
    void handleCacheInvalidate(req, res);
  });

  // ==========================================================================
  // 1. VECTOR GENERATION & AI ENRICHMENT EDGE LISTENER ENDPOINT
  // ==========================================================================
  app.post('/api/edge/vector-listener', strictApiLimiter, (req, res) => {
    void handleVectorListener(req, res);
  });

  // ==========================================================================
  // 2. REDIS-CACHED ADAMIC-ADAR 2-HOP GRAPH RECOMMENDATION ENDPOINT
  // ==========================================================================
  app.post('/api/retention/pymk', (req, res) => {
    void handlePymk(req, res);
  });

  // ==========================================================================
  // 3. REDIS GRAPH CACHE INVALIDATION ENDPOINT
  // ==========================================================================
  app.post('/api/retention/invalidate-graph', (req, res) => {
    void handleInvalidateGraph(req, res);
  });

  // ==========================================================================
  // 4. USER TOWER EMBEDDING & 768-DIM TWO-TOWER CANDIDATE RETRIEVAL ENDPOINTS
  // ==========================================================================
  app.post('/api/retention/user-embedding', (req, res) => {
    void handleUserEmbedding(req, res);
  });

  app.post('/api/retention/feed-candidates', (req, res) => {
    void handleFeedCandidates(req, res);
  });

  // ==========================================================================
  // 5. CACHE & VECTOR EDGE LISTENER TELEMETRY ENDPOINT (ADMIN ONLY WHEN SUPABASE ACTIVE)
  // ==========================================================================
  app.get('/api/retention/telemetry', (req, res) => {
    void handleRetentionTelemetry(req, res);
  });

  // ==========================================================================
  // 6. ROOM PROFILE ICON DATABASE SYNC ENDPOINT
  // ==========================================================================
  app.post('/api/rooms/sync-icon', strictApiLimiter, async (req, res) => {
    try {
      const parsedBody = parseAndValidateBody(req, roomSyncIconSchema);
      if (!parsedBody.ok) {
        res.status(400).json({ ok: false, error: parsedBody.error });
        return;
      }

      const { roomId, roomName, iconEmoji, iconBg } = parsedBody.data;
      const cleanIcon = sanitizeRoomIconPayload(iconEmoji, iconBg);
      if (!cleanIcon) {
        res.status(400).json({ ok: false, error: 'Valid room icon payload is required' });
        return;
      }

      const sb = getServerSupabase();
      if (!sb) {
        res.json({ ok: true, persisted: false });
        return;
      }

      const caller = await authenticateRequest(req, sb);
      if (!caller) {
        res.status(401).json({ ok: false, error: 'Authentication required' });
        return;
      }
      if (caller.isSuspended) {
        res.status(403).json({ ok: false, error: 'Account is suspended' });
        return;
      }

      let targetRoom: { id: string; creator_user_id: string | null } | null = null;
      const isUuid = Boolean(roomId && UUID_REGEX.test(String(roomId)));

      if (isUuid) {
        const { data } = await sb
          .from('community_rooms')
          .select('id, creator_user_id')
          .eq('id', String(roomId))
          .maybeSingle();
        if (data) targetRoom = data as { id: string; creator_user_id: string | null };
      }

      if (!targetRoom && roomName && String(roomName).trim()) {
        const { data } = await sb
          .from('community_rooms')
          .select('id, creator_user_id')
          .ilike('name', String(roomName).trim())
          .maybeSingle();
        if (data) targetRoom = data as { id: string; creator_user_id: string | null };
      }

      if (!targetRoom) {
        res.status(404).json({ ok: false, error: 'Room not found' });
        return;
      }

      const isRoomOwner = Boolean(
        targetRoom.creator_user_id && targetRoom.creator_user_id === caller.user.id
      );
      if (!isRoomOwner && !caller.isAdmin) {
        res.status(403).json({ ok: false, error: 'Only the room creator or an admin can edit this icon' });
        return;
      }

      const { data: rows, error } = await sb
        .from('community_rooms')
        .update({
          icon_emoji: cleanIcon.iconEmoji,
          icon_bg: cleanIcon.iconBg,
        })
        .eq('id', targetRoom.id)
        .select('id');

      if (error) {
        logServerWarn('rooms.syncIcon', 'Supabase update failed', error);
      } else if (Array.isArray(rows) && rows.length > 0) {
        await redisCache.delMany([CACHE_KEYS.PUBLIC_ROOMS]);
      }

      res.json({
        ok: true,
        persisted: !error && Array.isArray(rows) && rows.length > 0,
      });
    } catch (err) {
      logServerError('rooms.syncIcon', 'Room icon sync failed', err);
      res.status(500).json({ ok: false, error: 'Room icon sync failed' });
    }
  });

  // ==========================================================================
  // 7. ROOM IMAGE & VIDEO UPLOAD + STREAMING ENDPOINTS
  // ==========================================================================
  app.post(
    '/api/rooms/upload-media',
    strictApiLimiter,
    uploadJsonMiddleware,
    async (req, res) => {
      try {
        const sb = getServerSupabase();
        if (sb) {
          const caller = await authenticateRequest(req, sb);
          if (!caller) {
            res.status(401).json({ ok: false, error: 'Authentication required' });
            return;
          }
          if (caller.isSuspended) {
            res.status(403).json({ ok: false, error: 'Account is suspended' });
            return;
          }
        }

        const parsedBody = parseAndValidateBody(req, roomUploadMediaSchema);
        if (!parsedBody.ok) {
          res.status(400).json({ ok: false, error: parsedBody.error });
          return;
        }

        const { dataUrl, mimeType, mediaType, roomId } = parsedBody.data;

        const base64MarkerIdx = dataUrl.indexOf(';base64,');
        if (!dataUrl.startsWith('data:') || base64MarkerIdx === -1) {
          res.status(400).json({ ok: false, error: 'Invalid base64 dataUrl format' });
          return;
        }

        const headerMime = dataUrl.slice(5, base64MarkerIdx).split(';')[0].trim().toLowerCase();
        const requestedMime = String(mimeType || headerMime || '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        const detectedMime = headerMime || requestedMime;

        const extMap: Record<string, string> = {
          'image/jpeg': 'jpg',
          'image/jpg': 'jpg',
          'image/png': 'png',
          'image/webp': 'webp',
          'image/gif': 'gif',
          'image/avif': 'avif',
          'video/mp4': 'mp4',
          'video/webm': 'webm',
          'video/quicktime': 'mov',
          'video/x-m4v': 'mp4',
          'video/ogg': 'ogv',
          'video/3gpp': 'mp4',
        };

        const ext = extMap[detectedMime];
        if (!ext) {
          res.status(400).json({ ok: false, error: 'Unsupported media file type' });
          return;
        }

        const base64Payload = dataUrl.slice(base64MarkerIdx + 8);
        const buffer = Buffer.from(base64Payload, 'base64');
        const resolvedType: 'image' | 'video' =
          mediaType === 'video' || detectedMime.startsWith('video/') ? 'video' : 'image';

        const maxBytes = resolvedType === 'video' ? 25 * 1024 * 1024 : 12 * 1024 * 1024;
        if (buffer.length === 0 || buffer.length > maxBytes) {
          res.status(400).json({ ok: false, error: 'Media file exceeds size limits' });
          return;
        }

        if (!isAllowedUploadMagicBytes(buffer, detectedMime)) {
          res.status(400).json({ ok: false, error: 'Media file signature validation failed' });
          return;
        }

        const cleanRoom = String(roomId || 'room')
          .replace(/[^a-zA-Z0-9_-]/g, '')
          .slice(0, 24) || 'room';
        const fileName = `${cleanRoom}_${Date.now()}_${crypto.randomUUID().slice(0, 12)}.${ext}`;

        // 1. Try uploading to Supabase Storage (`avatars` or `room-media` bucket) if configured
        if (sb) {
          for (const bucketName of ['avatars', 'room-media']) {
            try {
              const storagePath = `room-media/${fileName}`;
              const { error: upErr } = await sb.storage
                .from(bucketName)
                .upload(storagePath, buffer, {
                  contentType: detectedMime,
                  upsert: true,
                });
              if (!upErr) {
                const { data: pubData } = sb.storage.from(bucketName).getPublicUrl(storagePath);
                if (pubData?.publicUrl) {
                  res.json({
                    ok: true,
                    mediaUrl: pubData.publicUrl,
                    mediaType: resolvedType,
                    source: `supabase-storage:${bucketName}`,
                  });
                  return;
                }
              }
            } catch (err) {
              logServerWarn('rooms.uploadMedia', `Supabase bucket ${bucketName} upload failed; trying next fallback`, err);
            }
          }
        }

        // 2. Save to local server media directory and serve via `/api/rooms/media/:fileName`
        const filePath = path.resolve(ROOM_MEDIA_DIR, fileName);
        if (!filePath.startsWith(ROOM_MEDIA_DIR + path.sep)) {
          res.status(400).json({ ok: false, error: 'Invalid target media path' });
          return;
        }
        fs.writeFileSync(filePath, buffer);

        res.json({
          ok: true,
          mediaUrl: `/api/rooms/media/${fileName}`,
          mediaType: resolvedType,
          source: 'server-media-store',
        });
      } catch (err) {
        logServerError('rooms.uploadMedia', 'Media upload failed', err);
        res.status(500).json({ ok: false, error: 'Media upload failed' });
      }
    }
  );

  app.post('/api/rooms/send-message', strictApiLimiter, async (req, res) => {
    try {
      const parsedBody = parseAndValidateBody(req, roomSendMessageSchema);
      if (!parsedBody.ok) {
        res.status(400).json({ ok: false, error: parsedBody.error });
        return;
      }

      const {
        roomId,
        authorName,
        authorUsername,
        authorAvatar,
        authorCampus,
        authorMaskEmoji,
        authorAlias,
        isAnonymous,
        text,
        replyToId,
        replyToAuthorName,
        replyToText,
      } = parsedBody.data;

      const trimmedText = text.slice(0, 4000);
      const mediaMatch = trimmedText.match(
        /^\s*\[BOPOI_MEDIA:(image|video|gif)\|([^\]]+)\]\r?\n?([\s\S]*)$/
      );
      let safeText = trimmedText;
      if (mediaMatch) {
        const cleanMedia = sanitizeSafeMediaUrl(mediaMatch[2], {
          allowDataImage: true,
          allowDataVideo: true,
          allowRelativeApiMedia: true,
        });
        if (!cleanMedia) {
          res.status(400).json({ ok: false, error: 'Invalid media attachment URL' });
          return;
        }
        safeText = `[BOPOI_MEDIA:${mediaMatch[1]}|${cleanMedia}]\n${mediaMatch[3] || ''}`;
      }

      const sb = getServerSupabase();
      if (!sb || !UUID_REGEX.test(String(roomId))) {
        res.json({ ok: true, persisted: false });
        return;
      }

      const caller = await authenticateRequest(req, sb);
      if (!caller) {
        res.status(401).json({ ok: false, error: 'Authentication required' });
        return;
      }
      if (caller.isSuspended) {
        res.status(403).json({ ok: false, error: 'Account is suspended' });
        return;
      }

      const { data: roomRow } = await sb
        .from('community_rooms')
        .select('id, is_locked, is_anonymous_only')
        .eq('id', String(roomId))
        .maybeSingle();

      if (!roomRow) {
        res.status(404).json({ ok: false, error: 'Room not found' });
        return;
      }
      if (roomRow.is_locked && !caller.isAdmin) {
        res.status(403).json({ ok: false, error: 'Room is locked by moderators' });
        return;
      }

      const effectiveAnon = roomRow.is_anonymous_only ? true : Boolean(isAnonymous ?? true);
      const validReplyUuid =
        replyToId && UUID_REGEX.test(String(replyToId)) ? String(replyToId) : null;

      const safeAuthorAvatar =
        typeof authorAvatar === 'string' && authorAvatar.startsWith('bopoi-char:')
          ? authorAvatar.slice(0, 500)
          : sanitizeSafeMediaUrl(authorAvatar, { allowDataVideo: false }) || null;

      const { data: inserted, error } = await sb
        .from('room_messages')
        .insert({
          room_id: String(roomId),
          author_user_id: caller.user.id,
          author_name: String(authorName || 'Anonymous User').slice(0, 80),
          author_username: effectiveAnon
            ? 'anon_user'
            : String(caller.profile?.username || authorUsername || 'bopoi_user').slice(0, 40),
          author_avatar: effectiveAnon ? null : safeAuthorAvatar,
          author_campus: authorCampus ? String(authorCampus).slice(0, 80) : null,
          author_mask_emoji: authorMaskEmoji ? String(authorMaskEmoji).slice(0, 32) : null,
          author_alias: authorAlias ? String(authorAlias).slice(0, 80) : null,
          is_anonymous: effectiveAnon,
          text: safeText,
          reply_to_id: validReplyUuid,
          reply_to_author_name: replyToAuthorName ? String(replyToAuthorName).slice(0, 80) : null,
          reply_to_text: replyToText ? String(replyToText).slice(0, 280) : null,
        })
        .select('id')
        .maybeSingle();

      if (error) {
        logServerWarn('rooms.sendMessage', 'Supabase insert failed', error);
      } else if (inserted?.id) {
        await redisCache.delMany([CACHE_KEYS.PUBLIC_ROOMS]);
      }

      res.json({
        ok: !error && Boolean(inserted?.id),
        persisted: !error && Boolean(inserted?.id),
        id: inserted?.id || null,
      });
    } catch (err) {
      logServerError('rooms.sendMessage', 'Room message persist failed', err);
      res.status(500).json({ ok: false, error: 'Room message persist failed' });
    }
  });

  app.get('/api/rooms/media/:fileName', (req, res) => {
    try {
      const rawName = String(req.params.fileName || '');
      if (!/^[a-zA-Z0-9._-]+$/.test(rawName) || rawName.includes('..')) {
        res.status(400).end();
        return;
      }

      const safeName = path.basename(rawName);
      const filePath = path.resolve(ROOM_MEDIA_DIR, safeName);
      if (!filePath.startsWith(ROOM_MEDIA_DIR + path.sep) || !fs.existsSync(filePath)) {
        res.status(404).end();
        return;
      }

      const ext = path.extname(safeName).toLowerCase().replace('.', '');
      const mimeMap: Record<string, string> = {
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        png: 'image/png',
        webp: 'image/webp',
        gif: 'image/gif',
        avif: 'image/avif',
        mp4: 'video/mp4',
        webm: 'video/webm',
        mov: 'video/quicktime',
        ogv: 'video/ogg',
      };
      const contentType = mimeMap[ext];
      if (!contentType) {
        res.status(404).end();
        return;
      }

      const stat = fs.statSync(filePath);
      const fileSize = stat.size;
      const range = req.headers.range;

      // Support HTTP byte-range requests with strict bounds validation
      if (range && contentType.startsWith('video/')) {
        const rangeMatch = /^bytes=(\d+)-(\d*)$/.exec(String(range).trim());
        if (!rangeMatch) {
          res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
          res.end();
          return;
        }
        const start = parseInt(rangeMatch[1], 10);
        const end = rangeMatch[2] ? parseInt(rangeMatch[2], 10) : fileSize - 1;
        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          start < 0 ||
          end >= fileSize ||
          start > end
        ) {
          res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
          res.end();
          return;
        }
        const chunksize = end - start + 1;
        const fileStream = fs.createReadStream(filePath, { start, end });
        fileStream.on('error', (streamErr) => {
          logServerError('rooms.mediaStream', 'Range stream read failed', streamErr);
          if (!res.headersSent) res.status(500).end();
          else res.destroy();
        });
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunksize,
          'Content-Type': contentType,
          'Content-Security-Policy': "sandbox; default-src 'none'",
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'public, max-age=86400',
        });
        fileStream.pipe(res);
        return;
      }

      res.writeHead(200, {
        'Content-Length': fileSize,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Content-Security-Policy': "sandbox; default-src 'none'",
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'public, max-age=86400',
      });
      const fullStream = fs.createReadStream(filePath);
      fullStream.on('error', (streamErr) => {
        logServerError('rooms.mediaStream', 'Full stream read failed', streamErr);
        if (!res.headersSent) res.status(500).end();
        else res.destroy();
      });
      fullStream.pipe(res);
    } catch (err) {
      logServerError('rooms.mediaStream', 'Failed to serve room media', err);
      if (!res.headersSent) res.status(500).end();
    }
  });

  // ==========================================================================
  // 8. MODERATION REPORTS & LIVE TWO-WAY TICKET CHAT ENDPOINTS
  // ==========================================================================
  const REPORTS_STORE_FILE = '/tmp/bopoi-reports-store.json';

  const readServerReportsStore = (): any[] => {
    try {
      if (!fs.existsSync(REPORTS_STORE_FILE)) return [];
      const raw = fs.readFileSync(REPORTS_STORE_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      logServerWarn('reports.store', 'Failed reading local reports store', err);
      return [];
    }
  };

  const writeServerReportsStore = (items: any[]) => {
    try {
      fs.writeFileSync(REPORTS_STORE_FILE, JSON.stringify(items.slice(0, 500)), 'utf-8');
    } catch (err) {
      logServerWarn('reports.store', 'Failed writing local reports store', err);
    }
  };

  const formatRelTs = (ts: number) => {
    const mins = Math.floor(Math.max(0, Date.now() - ts) / 60000);
    if (mins < 1) return 'Just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return `${Math.floor(hrs / 24)}d ago`;
  };

  const serializeEnvelope = (rep: any) =>
    `__BOPOI_CASE_V1__:${JSON.stringify({
      __v: 1,
      notes: rep.adminNotes || undefined,
      targetPreview: rep.targetPreview || undefined,
      reporterLastReadAt: rep.reporterLastReadAt || undefined,
      moderatorLastReadAt: rep.moderatorLastReadAt || undefined,
      messages: Array.isArray(rep.ticketMessages) ? rep.ticketMessages : [],
    })}`;

  const parseEnvelope = (raw?: string | null) => {
    if (!raw || typeof raw !== 'string') return { ticketMessages: [] as any[] };
    if (raw.startsWith('__BOPOI_CASE_V1__:')) {
      try {
        const parsed = JSON.parse(raw.slice('__BOPOI_CASE_V1__:'.length));
        return {
          adminNotes: typeof parsed.notes === 'string' ? parsed.notes : undefined,
          targetPreview: typeof parsed.targetPreview === 'string' ? parsed.targetPreview : undefined,
          reporterLastReadAt:
            typeof parsed.reporterLastReadAt === 'number' ? parsed.reporterLastReadAt : undefined,
          moderatorLastReadAt:
            typeof parsed.moderatorLastReadAt === 'number' ? parsed.moderatorLastReadAt : undefined,
          ticketMessages: Array.isArray(parsed.messages) ? parsed.messages : [],
        };
      } catch (err) {
        logServerWarn('reports.envelope', 'Failed parsing report case envelope JSON', err);
        return { adminNotes: raw, ticketMessages: [] as any[] };
      }
    }
    return { adminNotes: raw, ticketMessages: [] as any[] };
  };

  const mapSupabaseReportRow = (r: any) => {
    const parsed = parseEnvelope(r.admin_notes);
    const createdTs = r.created_at ? new Date(r.created_at).getTime() : Date.now();
    return {
      id: r.id,
      reporterUserId: r.reporter_user_id || undefined,
      reporterUsername: r.reporter_username || undefined,
      targetType: r.target_type || 'social_post',
      targetId: r.target_id || '',
      targetPreview: parsed.targetPreview,
      reason: r.reason || '',
      status: r.status || 'pending',
      adminNotes: parsed.adminNotes,
      ticketMessages: parsed.ticketMessages,
      reporterLastReadAt: parsed.reporterLastReadAt,
      moderatorLastReadAt: parsed.moderatorLastReadAt,
      createdAt: formatRelTs(createdTs),
      createdTimestamp: createdTs,
      resolvedAt: r.resolved_at ? formatRelTs(new Date(r.resolved_at).getTime()) : undefined,
    };
  };

  app.get('/api/reports', async (req, res) => {
    try {
      const parsedQuery = validateQueryParams(
        req.query as Record<string, unknown>,
        reportsGetQuerySchema
      );
      if (!parsedQuery.ok) {
        res.status(400).json({ ok: false, error: parsedQuery.error });
        return;
      }

      const sb = getServerSupabase();
      const caller = sb ? await authenticateRequest(req, sb) : null;
      if (sb && !caller) {
        res.status(401).json({ ok: false, error: 'Authentication required' });
        return;
      }

      const wantsAdmin = parsedQuery.data.isAdmin === 'true';
      if (sb && wantsAdmin && !caller?.isAdmin) {
        res.status(403).json({ ok: false, error: 'Admin privileges required' });
        return;
      }

      const effectiveUserId =
        sb && caller ? caller.user.id : String(parsedQuery.data.userId || '').trim();
      const effectiveUsername =
        sb && caller
          ? String(caller.profile?.username || '').trim().toLowerCase()
          : String(parsedQuery.data.username || '').trim().toLowerCase();

      const localStore = readServerReportsStore();
      let remoteRows: any[] = [];

      if (sb && caller) {
        try {
          if (wantsAdmin && caller.isAdmin) {
            const { data } = await sb
              .from('moderation_reports')
              .select('*')
              .order('created_at', { ascending: false })
              .limit(150);
            if (Array.isArray(data)) remoteRows = data.map(mapSupabaseReportRow);
          } else {
            const { data } = await sb
              .from('moderation_reports')
              .select('*')
              .eq('reporter_user_id', caller.user.id)
              .order('created_at', { ascending: false })
              .limit(100);
            if (Array.isArray(data)) remoteRows = data.map(mapSupabaseReportRow);
          }
        } catch (err) {
          logServerWarn('reports.list', 'Supabase reports fetch failed; falling back to local store', err);
        }
      }

      const isAdminView = sb ? wantsAdmin && Boolean(caller?.isAdmin) : wantsAdmin;
      const filteredLocal = isAdminView
        ? localStore
        : localStore.filter((r) => {
            if (effectiveUserId && r.reporterUserId === effectiveUserId) return true;
            if (
              effectiveUsername &&
              SAFE_USERNAME_REGEX.test(effectiveUsername) &&
              String(r.reporterUsername || '').toLowerCase() === effectiveUsername
            ) {
              return true;
            }
            return false;
          });

      const mergedMap = new Map<string, any>();
      [...filteredLocal, ...remoteRows].forEach((r) => {
        const prev = mergedMap.get(r.id);
        if (!prev) {
          mergedMap.set(r.id, r);
          return;
        }
        const msgMap = new Map<string, any>();
        [...(prev.ticketMessages || []), ...(r.ticketMessages || [])].forEach((m: any) =>
          msgMap.set(m.id, m)
        );
        mergedMap.set(r.id, {
          ...prev,
          ...r,
          status: r.status !== 'pending' ? r.status : prev.status,
          targetPreview: r.targetPreview || prev.targetPreview,
          adminNotes: r.adminNotes || prev.adminNotes,
          reporterLastReadAt:
            Math.max(prev.reporterLastReadAt || 0, r.reporterLastReadAt || 0) || undefined,
          moderatorLastReadAt:
            Math.max(prev.moderatorLastReadAt || 0, r.moderatorLastReadAt || 0) || undefined,
          ticketMessages: Array.from(msgMap.values()).sort(
            (a: any, b: any) => (a.createdTimestamp || 0) - (b.createdTimestamp || 0)
          ),
        });
      });

      const reports = Array.from(mergedMap.values()).sort(
        (a, b) => (b.createdTimestamp || 0) - (a.createdTimestamp || 0)
      );
      res.json({ ok: true, reports });
    } catch (err) {
      logServerError('reports.list', 'Failed to fetch reports', err);
      res.status(500).json({ ok: false, error: 'Failed to fetch reports' });
    }
  });

  app.post('/api/reports/create', strictApiLimiter, async (req, res) => {
    try {
      const parsedBody = parseAndValidateBody(req, reportCreateSchema);
      if (!parsedBody.ok) {
        res.status(400).json({ ok: false, error: parsedBody.error });
        return;
      }

      const sb = getServerSupabase();
      const caller = sb ? await authenticateRequest(req, sb) : null;
      if (sb && !caller) {
        res.status(401).json({ ok: false, error: 'Authentication required' });
        return;
      }

      const rawReport = parsedBody.data.report;

      const sanitizedReport = {
        ...rawReport,
        id: String(rawReport.id).slice(0, 80),
        reporterUserId: sb && caller ? caller.user.id : rawReport.reporterUserId,
        reporterUsername:
          sb && caller
            ? caller.profile?.username || rawReport.reporterUsername || 'bopoi_user'
            : String(rawReport.reporterUsername || 'bopoi_user').slice(0, 40),
        targetType: String(rawReport.targetType || 'social_post').slice(0, 40),
        targetId: String(rawReport.targetId || rawReport.id).slice(0, 120),
        reason: String(rawReport.reason || 'Reported content').slice(0, 1000),
        status: 'pending',
      };

      const store = readServerReportsStore();
      const idx = store.findIndex((r) => r.id === sanitizedReport.id);
      if (idx >= 0) {
        store[idx] = { ...store[idx], ...sanitizedReport };
      } else {
        store.unshift(sanitizedReport);
      }
      writeServerReportsStore(store);

      let canonicalId = sanitizedReport.id;
      if (sb && caller) {
        try {
          const envelope = serializeEnvelope(sanitizedReport);
          const { data: inserted } = await sb
            .from('moderation_reports')
            .insert({
              ...(UUID_REGEX.test(sanitizedReport.id) ? { id: sanitizedReport.id } : {}),
              reporter_user_id: caller.user.id,
              reporter_username: sanitizedReport.reporterUsername,
              target_type: sanitizedReport.targetType,
              target_id: sanitizedReport.targetId,
              reason: sanitizedReport.reason,
              status: 'pending',
              admin_notes: envelope,
            })
            .select('id')
            .maybeSingle();

          if (inserted?.id) {
            canonicalId = inserted.id;
          }
        } catch (err) {
          logServerWarn('reports.create', 'Supabase report insert failed; persisted locally', err);
        }
      }

      res.json({ ok: true, id: canonicalId });
    } catch (err) {
      logServerError('reports.create', 'Failed to create report', err);
      res.status(500).json({ ok: false, error: 'Failed to create report' });
    }
  });

  app.post('/api/reports/message', strictApiLimiter, async (req, res) => {
    try {
      const parsedBody = parseAndValidateBody(req, reportMessageSchema);
      if (!parsedBody.ok) {
        res.status(400).json({ ok: false, error: parsedBody.error });
        return;
      }

      const sb = getServerSupabase();
      const caller = sb ? await authenticateRequest(req, sb) : null;
      if (sb && !caller) {
        res.status(401).json({ ok: false, error: 'Authentication required' });
        return;
      }

      const { reportId, message, fullReport } = parsedBody.data;

      const senderRole = message.senderRole === 'moderator' ? 'moderator' : 'reporter';
      if (sb && caller && senderRole === 'moderator' && !caller.isAdmin) {
        res.status(403).json({ ok: false, error: 'Moderator role requires admin privileges' });
        return;
      }

      let dbReportRow: any = null;
      if (sb && UUID_REGEX.test(String(reportId))) {
        const { data } = await sb
          .from('moderation_reports')
          .select('*')
          .eq('id', String(reportId))
          .maybeSingle();
        dbReportRow = data;
      }

      const store = readServerReportsStore();
      const idx = store.findIndex((r) => r.id === reportId);
      const existingFromDb = dbReportRow ? mapSupabaseReportRow(dbReportRow) : null;
      const baseReport =
        idx >= 0
          ? { ...(existingFromDb || {}), ...store[idx] }
          : existingFromDb ||
            (fullReport && typeof fullReport === 'object'
              ? {
                  ...fullReport,
                  id: String(reportId),
                  reporterUserId: sb && caller ? caller.user.id : fullReport.reporterUserId,
                }
              : null);

      if (!baseReport) {
        res.status(404).json({ ok: false, error: 'Report ticket not found' });
        return;
      }

      if (sb && caller && !caller.isAdmin) {
        const ownerId = dbReportRow?.reporter_user_id || baseReport.reporterUserId;
        if (!ownerId || ownerId !== caller.user.id) {
          res.status(403).json({ ok: false, error: 'Not authorized for this report ticket' });
          return;
        }
        if (baseReport.status && baseReport.status !== 'pending') {
          res.status(403).json({ ok: false, error: 'Cannot reply to a closed ticket' });
          return;
        }
      }

      const cleanMessage = {
        ...message,
        id: String(message.id || `rcm_${Date.now()}`).slice(0, 80),
        reportId: String(reportId),
        senderRole,
        text: String(message.text).trim().slice(0, 2000),
        createdTimestamp: Number(message.createdTimestamp) || Date.now(),
      };

      const existingMsgs = Array.isArray(baseReport.ticketMessages)
        ? baseReport.ticketMessages
        : [];
      const hasMsg = existingMsgs.some((m: any) => m.id === cleanMessage.id);
      const nextMessages = hasMsg ? existingMsgs : [...existingMsgs, cleanMessage];
      const updatedReport = {
        ...baseReport,
        ticketMessages: nextMessages,
        reporterLastReadAt:
          senderRole === 'reporter' ? cleanMessage.createdTimestamp : baseReport.reporterLastReadAt,
        moderatorLastReadAt:
          senderRole === 'moderator' ? cleanMessage.createdTimestamp : baseReport.moderatorLastReadAt,
      };

      if (idx >= 0) {
        store[idx] = updatedReport;
      } else {
        store.unshift(updatedReport);
      }
      writeServerReportsStore(store);

      if (sb && UUID_REGEX.test(String(reportId))) {
        try {
          const envelope = serializeEnvelope(updatedReport);
          await sb
            .from('moderation_reports')
            .update({ admin_notes: envelope })
            .eq('id', String(reportId));

          if (
            senderRole === 'moderator' &&
            updatedReport.reporterUserId &&
            UUID_REGEX.test(String(updatedReport.reporterUserId))
          ) {
            await sb.from('notifications').insert({
              recipient_user_id: String(updatedReport.reporterUserId),
              type: 'report_reply',
              title: 'Moderator replied to your ticket',
              body: cleanMessage.text.slice(0, 120),
              target_view: 'inbox',
              target_id: String(reportId),
              actor_name: String(cleanMessage.senderName || 'Platform Moderator').slice(0, 80),
              actor_username: String(cleanMessage.senderUsername || 'moderator').slice(0, 40),
              is_anonymous: false,
            });
          }
        } catch (err) {
          logServerWarn('reports.message', 'Supabase ticket message sync failed; local store synced', err);
        }
      }

      res.json({ ok: true, report: updatedReport });
    } catch (err) {
      logServerError('reports.message', 'Failed to save report message', err);
      res.status(500).json({ ok: false, error: 'Failed to save report message' });
    }
  });

  app.post('/api/reports/read', async (req, res) => {
    try {
      const parsedBody = parseAndValidateBody(req, reportReadSchema);
      if (!parsedBody.ok) {
        res.status(400).json({ ok: false, error: parsedBody.error });
        return;
      }

      const sb = getServerSupabase();
      const caller = sb ? await authenticateRequest(req, sb) : null;
      if (sb && !caller) {
        res.status(401).json({ ok: false, error: 'Authentication required' });
        return;
      }

      const { reportId, viewerRole, timestamp } = parsedBody.data;

      if (sb && caller && viewerRole === 'moderator' && !caller.isAdmin) {
        res.status(403).json({ ok: false, error: 'Admin privileges required' });
        return;
      }

      const ts = Number(timestamp) || Date.now();
      const store = readServerReportsStore();
      const idx = store.findIndex((r) => r.id === reportId);
      if (idx >= 0) {
        if (sb && caller && !caller.isAdmin && store[idx].reporterUserId !== caller.user.id) {
          res.status(403).json({ ok: false, error: 'Not authorized for this report' });
          return;
        }
        store[idx] = {
          ...store[idx],
          ...(viewerRole === 'reporter' ? { reporterLastReadAt: ts } : { moderatorLastReadAt: ts }),
        };
        writeServerReportsStore(store);
      }
      res.json({ ok: true });
    } catch (err) {
      logServerError('reports.read', 'Failed to mark report read', err);
      res.status(500).json({ ok: false, error: 'Failed to mark report read' });
    }
  });

  app.post('/api/reports/resolve', strictApiLimiter, async (req, res) => {
    try {
      const parsedBody = parseAndValidateBody(req, reportResolveSchema);
      if (!parsedBody.ok) {
        res.status(400).json({ ok: false, error: parsedBody.error });
        return;
      }

      const sb = getServerSupabase();
      const caller = sb ? await authenticateRequest(req, sb) : null;
      if (sb && !caller) {
        res.status(401).json({ ok: false, error: 'Authentication required' });
        return;
      }
      if (sb && !caller?.isAdmin) {
        res.status(403).json({ ok: false, error: 'Admin privileges required' });
        return;
      }

      const { reportId, status, systemMessage, adminNotes, fullReport } = parsedBody.data;

      const store = readServerReportsStore();
      const idx = store.findIndex((r) => r.id === reportId);
      const baseReport = idx >= 0 ? store[idx] : fullReport || { id: reportId, ticketMessages: [] };
      const existingMsgs = Array.isArray(baseReport.ticketMessages)
        ? baseReport.ticketMessages
        : [];
      const nextMessages =
        systemMessage && !existingMsgs.some((m: any) => m.id === systemMessage.id)
          ? [...existingMsgs, systemMessage]
          : existingMsgs;

      const updatedReport = {
        ...baseReport,
        status: String(status),
        adminNotes:
          typeof adminNotes === 'string' ? adminNotes.slice(0, 1000) : baseReport.adminNotes,
        resolvedAt: 'Just now',
        ticketMessages: nextMessages,
      };

      if (idx >= 0) {
        store[idx] = updatedReport;
      } else {
        store.unshift(updatedReport);
      }
      writeServerReportsStore(store);

      if (sb && UUID_REGEX.test(String(reportId))) {
        try {
          const envelope = serializeEnvelope(updatedReport);
          await sb
            .from('moderation_reports')
            .update({
              status: String(status),
              admin_notes: envelope,
              resolved_at: new Date().toISOString(),
            })
            .eq('id', String(reportId));

          if (
            updatedReport.reporterUserId &&
            UUID_REGEX.test(String(updatedReport.reporterUserId))
          ) {
            await sb.from('notifications').insert({
              recipient_user_id: String(updatedReport.reporterUserId),
              type: 'report_status_updated',
              title: `Ticket marked as ${status}`,
              body: String(
                systemMessage?.text ||
                  `Bopoi Moderation updated your report status to ${status}.`
              ).slice(0, 200),
              target_view: 'inbox',
              target_id: String(reportId),
              actor_name: 'Bopoi Moderation',
              actor_username: 'moderator',
              is_anonymous: false,
            });
          }
        } catch (err) {
          logServerWarn('reports.resolve', 'Supabase ticket resolve sync failed; local store synced', err);
        }
      }

      res.json({ ok: true, report: updatedReport });
    } catch (err) {
      logServerError('reports.resolve', 'Failed to resolve report', err);
      res.status(500).json({ ok: false, error: 'Failed to resolve report' });
    }
  });

  // ==========================================================================
  // 9. KLIPY GIF SEARCH & TRENDING PROXY ENDPOINTS (Cached, Key Protected)
  // ==========================================================================
  app.get('/api/gifs/trending', async (req, res) => {
    try {
      const parsed = validateQueryParams(req.query as Record<string, unknown>, gifQuerySchema);
      if (!parsed.ok) {
        res.status(400).json({ ok: false, error: parsed.error, items: [] });
        return;
      }

      const result = await fetchKlipyCatalog({
        mode: 'trending',
        page: parsed.data.page,
        perPage: parsed.data.per_page,
        customerId: parsed.data.customer_id,
      });
      res.status(result.status).json(result);
    } catch (err) {
      logServerError('gifs.trending', 'Failed to fetch trending GIFs', err);
      res.status(500).json({
        ok: false,
        configured: Boolean((process.env.KLIPY_API_KEY || '').trim()),
        error: 'Failed to fetch trending GIFs',
        items: [],
      });
    }
  });

  app.get('/api/gifs/search', async (req, res) => {
    try {
      const parsed = validateQueryParams(req.query as Record<string, unknown>, gifQuerySchema);
      if (!parsed.ok) {
        res.status(400).json({ ok: false, error: parsed.error, items: [] });
        return;
      }

      const q = parsed.data.q.trim();
      const result = await fetchKlipyCatalog({
        mode: q ? 'search' : 'trending',
        q,
        page: parsed.data.page,
        perPage: parsed.data.per_page,
        customerId: parsed.data.customer_id,
      });
      res.status(result.status).json(result);
    } catch (err) {
      logServerError('gifs.search', 'Failed to search GIFs', err);
      res.status(500).json({
        ok: false,
        configured: Boolean((process.env.KLIPY_API_KEY || '').trim()),
        error: 'Failed to search GIFs',
        items: [],
      });
    }
  });

  // Global /api JSON error handler (malformed JSON body, oversized payload, uncaught route errors)
  app.use(
    '/api',
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      const anyErr = err as { type?: string; status?: number; statusCode?: number; message?: string };
      if (anyErr?.type === 'entity.parse.failed' || (err instanceof SyntaxError && anyErr?.status === 400)) {
        res.status(400).json({ ok: false, error: 'Malformed JSON request body' });
        return;
      }
      if (anyErr?.type === 'entity.too.large' || anyErr?.status === 413 || anyErr?.statusCode === 413) {
        res.status(413).json({ ok: false, error: 'Request payload too large' });
        return;
      }
      logServerError('api.error', `Unhandled API error on ${req.method} ${req.originalUrl}`, err);
      if (!res.headersSent) {
        res.status(500).json({ ok: false, error: 'Internal server error' });
      }
    }
  );

  // Mount Vite dev server middleware or static production build
  if (process.env.NODE_ENV !== 'production') {
    app.use('/node_modules/.vite/deps', (req, res, next) => {
      if (req.method !== 'GET' || !req.path.endsWith('.js')) {
        next();
        return;
      }

      const chunks: Buffer[] = [];
      const origWrite = res.write.bind(res);
      const origEnd = res.end.bind(res);
      let bypassed = false;

      (res as any).write = (chunk: any, encoding?: any, cb?: any) => {
        if (bypassed) return origWrite(chunk, encoding, cb);
        if (res.statusCode !== 200) {
          bypassed = true;
          return origWrite(chunk, encoding, cb);
        }
        if (chunk) {
          chunks.push(
            Buffer.isBuffer(chunk)
              ? chunk
              : Buffer.from(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8')
          );
        }
        if (typeof encoding === 'function') encoding();
        else if (typeof cb === 'function') cb();
        return true;
      };

      (res as any).end = (chunk?: any, encoding?: any, cb?: any) => {
        if (typeof chunk === 'function') {
          cb = chunk;
          chunk = undefined;
        } else if (typeof encoding === 'function') {
          cb = encoding;
          encoding = undefined;
        }

        if (bypassed) return origEnd(chunk, encoding, cb);

        if (chunk) {
          chunks.push(
            Buffer.isBuffer(chunk)
              ? chunk
              : Buffer.from(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8')
          );
        }

        const fullBuf = chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0);
        const contentType = String(res.getHeader('content-type') || '');
        const hasEncoding = Boolean(res.getHeader('content-encoding'));

        if (
          res.statusCode !== 200 ||
          fullBuf.length === 0 ||
          hasEncoding ||
          !contentType.includes('javascript')
        ) {
          return origEnd(fullBuf.length > 0 ? fullBuf : undefined, cb);
        }

        let payload = fullBuf;
        const marker = Buffer.from('\n//# sourceMappingURL=data:');
        const markerIdx = fullBuf.lastIndexOf(marker);
        if (markerIdx >= 0) {
          const afterMarker = fullBuf.indexOf(10, markerIdx + marker.length);
          if (afterMarker === -1) {
            payload = fullBuf.subarray(0, markerIdx);
          }
        }

        const acceptEncoding = String(req.headers['accept-encoding'] || '');
        if (acceptEncoding.includes('gzip') && payload.length > 1024) {
          try {
            const gz = zlib.gzipSync(payload, { level: 6 });
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Vary', 'Accept-Encoding');
            res.setHeader('Content-Length', String(gz.length));
            res.removeHeader('etag');
            return origEnd(gz, cb);
          } catch (err) {
            logServerWarn('vite.gzip', 'Failed gzip compression on dev bundle; serving uncompressed', err);
          }
        }

        res.setHeader('Content-Length', String(payload.length));
        res.removeHeader('etag');
        return origEnd(payload, cb);
      };

      next();
    });

    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get(/.*/, (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    logServerInfo('server', `Bopoi Argon Engine listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  logServerError('server', 'Fatal startup failure', err);
  process.exit(1);
});
