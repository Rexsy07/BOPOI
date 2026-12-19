import { z } from 'zod';
import type { ApiRequest } from './retentionHandlers.js';
import { logServerWarn } from '../src/server/logger.js';

const CONTROL_CHAR_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export const safePlainText = (maxLen: number, minLen = 0) =>
  z
    .string()
    .transform((v) => v.replace(/\u0000/g, '').trim())
    .refine((v) => v.length >= minLen, {
      message: `Must be at least ${minLen} character(s)`,
    })
    .refine((v) => v.length <= maxLen, {
      message: `Must be at most ${maxLen} characters`,
    })
    .refine((v) => !CONTROL_CHAR_REGEX.test(v), {
      message: 'Contains invalid control characters',
    });

export const uuidStringSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'Invalid UUID format');

/**
 * Strips common prompt-injection delimiters/control directives while preserving
 * natural Gen-Z/student text for downstream classification and embeddings.
 */
export function sanitizeAiTextField(raw: string, maxLen: number): string {
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/<\s*\/?\s*(system|assistant|developer|instruction|tool_call)\s*>/gi, '')
    .trim()
    .slice(0, maxLen);
}

export const anonymousSignupSchema = z.object({
  username: z
    .string()
    .trim()
    .toLowerCase()
    .regex(
      /^[a-z0-9_]{3,30}$/,
      'Username must be 3–30 characters using only letters, numbers, and underscores.'
    ),
  displayName: safePlainText(30, 1),
  password: z
    .string()
    .min(8, 'Password must be between 8 and 128 characters long.')
    .max(128, 'Password must be between 8 and 128 characters long.'),
  email: z.string().optional(),
  campus: safePlainText(80, 0).optional(),
  bio: safePlainText(240, 0).optional(),
  avatarUrl: z.string().max(500).optional(),
});

export const authLoginSchema = z.object({
  identifier: safePlainText(160, 1).transform((v) => v.replace(/^@/, '').trim().toLowerCase()),
  password: z
    .string()
    .min(1, 'Password is required.')
    .max(128, 'Password is too long.'),
});

export const vectorListenerSchema = z.object({
  postId: safePlainText(100, 1),
  type: safePlainText(40, 0).optional(),
  category: safePlainText(60, 0).optional(),
  title: safePlainText(180, 0).optional(),
  content: safePlainText(4000, 1),
  hashtags: z.array(safePlainText(40, 0)).max(20).optional().default([]),
  authorCampus: safePlainText(80, 0).optional(),
});

export const pymkSchema = z.object({
  userId: safePlainText(80, 0).optional(),
  username: safePlainText(40, 0).optional(),
  campusId: safePlainText(80, 0).optional().default('global'),
  interestTags: z.array(safePlainText(48, 0)).max(30).optional().default([]),
  edges: z
    .array(
      z.object({
        followerUsername: z.string().max(64).optional(),
        followerId: z.string().max(80).optional(),
        followingUsername: z.string().max(64).optional(),
        followingId: z.string().max(80).optional(),
      })
    )
    .max(2000)
    .optional()
    .default([]),
  profiles: z
    .array(
      z
        .object({
          id: z.string().max(80).optional(),
          username: z.string().max(64).optional(),
          bio: z.string().max(500).optional(),
          interestTags: z.array(z.string().max(48)).max(20).optional(),
          isVerified: z.boolean().optional(),
          followersCount: z.number().finite().min(0).optional(),
        })
        .passthrough()
    )
    .max(500)
    .optional()
    .default([]),
  forceRefresh: z.boolean().optional().default(false),
});

export const invalidateGraphSchema = z.object({
  userId: safePlainText(80, 0).optional(),
  username: safePlainText(64, 0).optional(),
});

export const userEmbeddingSchema = z.object({
  userId: safePlainText(80, 0).optional().default('guest'),
  campus: safePlainText(80, 0).optional(),
  bio: safePlainText(500, 0).optional(),
  interestTags: z.array(safePlainText(48, 0)).max(20).optional().default([]),
  recentEngagedSignals: z.array(safePlainText(240, 0)).max(12).optional().default([]),
});

export const feedCandidatesSchema = z.object({
  userId: safePlainText(80, 0).optional().default('guest'),
  bio: safePlainText(500, 0).optional().default(''),
  interestTags: z.array(safePlainText(48, 0)).max(20).optional().default([]),
  recentEngagedSignals: z.array(safePlainText(240, 0)).max(12).optional().default([]),
  postsSnapshot: z
    .array(
      z.object({
        id: safePlainText(100, 1),
        type: safePlainText(40, 0).optional(),
        category: safePlainText(60, 0).optional(),
        title: safePlainText(180, 0).optional(),
        content: safePlainText(4000, 0).optional().default(''),
        hashtags: z.array(safePlainText(40, 0)).max(20).optional(),
        authorCampus: safePlainText(80, 0).optional(),
      })
    )
    .max(300)
    .optional()
    .default([]),
});

export const gifQuerySchema = z.object({
  q: z
    .string()
    .max(100, 'Search query is too long')
    .refine((v) => !CONTROL_CHAR_REGEX.test(v), 'Invalid characters in search query')
    .optional()
    .default(''),
  page: z.coerce.number().int().min(1).max(50).optional().default(1),
  per_page: z.coerce.number().int().min(6).max(36).optional().default(24),
  customer_id: z
    .string()
    .max(64)
    .regex(/^[a-zA-Z0-9_-]{1,64}$/, 'Invalid customer_id')
    .optional()
    .default('bopoi_social_user'),
});

export const roomSyncIconSchema = z.object({
  roomId: safePlainText(100, 0).optional(),
  roomName: safePlainText(120, 0).optional(),
  iconEmoji: z.string().min(1).max(250_000),
  iconBg: z.string().max(120).optional(),
});

export const roomUploadMediaSchema = z.object({
  dataUrl: z.string().min(16).max(35_000_000),
  mimeType: z.string().max(100).optional(),
  mediaType: z.enum(['image', 'video']).optional(),
  roomId: safePlainText(80, 0).optional(),
});

export const roomSendMessageSchema = z.object({
  roomId: safePlainText(100, 1),
  authorName: safePlainText(80, 0).optional(),
  authorUsername: safePlainText(40, 0).optional(),
  authorAvatar: z.string().max(2048).optional().nullable(),
  authorCampus: safePlainText(80, 0).optional().nullable(),
  authorMaskEmoji: z.string().max(32).optional().nullable(),
  authorAlias: safePlainText(80, 0).optional().nullable(),
  isAnonymous: z.boolean().optional().default(true),
  text: z.string().max(4000),
  replyToId: safePlainText(100, 0).optional().nullable(),
  replyToAuthorName: safePlainText(80, 0).optional().nullable(),
  replyToText: safePlainText(280, 0).optional().nullable(),
});

export const reportsGetQuerySchema = z.object({
  isAdmin: z.enum(['true', 'false']).optional(),
  userId: z.string().max(80).optional(),
  username: z.string().max(40).optional(),
});

export const reportCreateSchema = z.object({
  report: z
    .object({
      id: safePlainText(80, 1),
      reporterUserId: z.string().max(80).optional(),
      reporterUsername: z.string().max(40).optional(),
      targetType: safePlainText(40, 0).optional(),
      targetId: safePlainText(120, 0).optional(),
      targetPreview: safePlainText(500, 0).optional(),
      reason: safePlainText(1000, 1),
      ticketMessages: z.array(z.any()).max(100).optional(),
    })
    .passthrough(),
});

export const reportMessageSchema = z.object({
  reportId: safePlainText(80, 1),
  message: z
    .object({
      id: z.string().max(80).optional(),
      senderRole: z.enum(['reporter', 'moderator']).optional(),
      senderName: safePlainText(80, 0).optional(),
      senderUsername: safePlainText(40, 0).optional(),
      text: safePlainText(2000, 1),
      createdTimestamp: z.number().finite().optional(),
    })
    .passthrough(),
  fullReport: z.record(z.string(), z.any()).optional(),
});

export const reportReadSchema = z.object({
  reportId: safePlainText(80, 1),
  viewerRole: z.enum(['reporter', 'moderator']),
  timestamp: z.number().finite().optional(),
});

export const reportResolveSchema = z.object({
  reportId: safePlainText(80, 1),
  status: z.enum(['pending', 'resolved', 'dismissed']),
  systemMessage: z
    .object({
      id: z.string().max(80).optional(),
      text: z.string().max(2000).optional(),
    })
    .passthrough()
    .optional(),
  adminNotes: z.string().max(1000).optional(),
  fullReport: z.record(z.string(), z.any()).optional(),
});

export function parseAndValidateBody<T extends z.ZodTypeAny>(
  req: Pick<ApiRequest, 'body'>,
  schema: T
): { ok: true; data: z.infer<T> } | { ok: false; error: string } {
  let raw: unknown = req.body;
  if (raw === undefined || raw === null || raw === '') {
    raw = {};
  } else if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch (err) {
      logServerWarn('validation.json', 'Rejected malformed JSON string body', err);
      return { ok: false, error: 'Malformed JSON request body' };
    }
  }

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: 'Request body must be a JSON object' };
  }

  const result = schema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
    return {
      ok: false,
      error: `${path}${issue?.message || 'Invalid request payload'}`.slice(0, 220),
    };
  }
  return { ok: true, data: result.data };
}

export function validateQueryParams<T extends z.ZodTypeAny>(
  rawQuery: Record<string, unknown> | undefined,
  schema: T
): { ok: true; data: z.infer<T> } | { ok: false; error: string } {
  const flat: Record<string, unknown> = {};
  if (rawQuery && typeof rawQuery === 'object') {
    for (const [k, v] of Object.entries(rawQuery)) {
      flat[k] = Array.isArray(v) ? v[0] : v;
    }
  }
  const result = schema.safeParse(flat);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
    return {
      ok: false,
      error: `${path}${issue?.message || 'Invalid query parameters'}`.slice(0, 220),
    };
  }
  return { ok: true, data: result.data };
}
