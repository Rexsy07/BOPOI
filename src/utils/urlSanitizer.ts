import type { UserProfile } from '../types';
import { logClientWarn } from '../lib/clientNetwork.ts';

const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;
const RASTER_IMAGE_DATA_URL_REGEX =
  /^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,[A-Za-z0-9+/=\s]+$/i;
const VIDEO_DATA_URL_REGEX =
  /^data:video\/(?:mp4|webm|quicktime|ogg);base64,[A-Za-z0-9+/=\s]+$/i;
const SAFE_RELATIVE_API_MEDIA_REGEX = /^\/api\/rooms\/media\/[a-zA-Z0-9._-]+$/;
const SAFE_RELATIVE_ASSET_REGEX = /^\/(?:src\/)?assets\/(?:images\/)?[a-zA-Z0-9._-]+$/;

export interface MediaUrlSanitizeOptions {
  allowDataImage?: boolean;
  allowDataVideo?: boolean;
  allowRelativeApiMedia?: boolean;
}

/**
 * Validates that a URL is a safe media source (`https:`, `http:`, bounded relative `/api/rooms/media/:file`,
 * or strict non-SVG raster/video `data:` URLs). Blocks `javascript:`, `vbscript:`, `data:text/html`,
 * and `data:image/svg+xml` payloads.
 */
export function sanitizeSafeMediaUrl(
  rawUrl?: string | null,
  options: MediaUrlSanitizeOptions = {}
): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 25_000_000) return undefined;
  if (CONTROL_CHAR_REGEX.test(trimmed)) return undefined;

  // Never allow protocol-relative URLs (e.g. //evil.com) or path traversal
  if (trimmed.startsWith('//') || trimmed.includes('..')) {
    return undefined;
  }

  const {
    allowDataImage = true,
    allowDataVideo = true,
    allowRelativeApiMedia = true,
  } = options;

  if (allowRelativeApiMedia && (SAFE_RELATIVE_API_MEDIA_REGEX.test(trimmed) || SAFE_RELATIVE_ASSET_REGEX.test(trimmed))) {
    return trimmed;
  }

  if (/^data:/i.test(trimmed)) {
    if (allowDataImage && RASTER_IMAGE_DATA_URL_REGEX.test(trimmed)) {
      return trimmed.replace(/\s+/g, '');
    }
    if (allowDataVideo && VIDEO_DATA_URL_REGEX.test(trimmed)) {
      return trimmed.replace(/\s+/g, '');
    }
    return undefined;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch (err) {
    logClientWarn('sanitize_media_url_parse', err);
    return undefined;
  }

  return undefined;
}

/**
 * Validates an external link target (`https:` or `http:` only).
 */
export function sanitizeSafeExternalUrl(rawUrl?: string | null): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096 || CONTROL_CHAR_REGEX.test(trimmed)) {
    return undefined;
  }
  if (trimmed.startsWith('//')) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch (err) {
    logClientWarn('sanitize_external_url_parse', err);
    return undefined;
  }
  return undefined;
}

/**
 * Strips privileged role, verification, suspension, and identity keys from
 * untrusted client-side localStorage user overrides so database roles cannot
 * be elevated via browser storage tampering.
 */
export function stripSensitiveUserOverrideFields(
  override?: Partial<UserProfile> | null
): Partial<UserProfile> {
  if (!override || typeof override !== 'object') return {};
  const sanitized: Partial<UserProfile> = { ...override };
  delete sanitized.id;
  delete sanitized.email;
  delete sanitized.isAdmin;
  delete sanitized.role;
  delete sanitized.isCreator;
  delete sanitized.isVerified;
  delete sanitized.isSuspended;
  delete sanitized.suspensionReason;
  delete sanitized.followersCount;
  delete sanitized.followingCount;
  if (sanitized.avatarUrl !== undefined) {
    // Allow bopoi-char: configs or sanitized media URLs
    if (!sanitized.avatarUrl.startsWith('bopoi-char:')) {
      sanitized.avatarUrl = sanitizeSafeMediaUrl(sanitized.avatarUrl, {
        allowDataVideo: false,
      });
    }
  }
  return sanitized;
}

/**
 * Removes sensitive fields like email addresses before persisting a user snapshot
 * into browser localStorage.
 */
export function sanitizeUserForLocalStorage(user: UserProfile): UserProfile {
  return {
    ...user,
    email: '',
  };
}

/**
 * Normalizes a CSS hex background color for room icons.
 */
export function sanitizeHexColor(raw?: string | null, fallback = '#5420F5'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(trimmed) ? trimmed : fallback;
}
