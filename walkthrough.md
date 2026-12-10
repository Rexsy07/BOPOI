# Security Summary

**Reviewed Files**: 31
**Issues Resolved**: 14

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Vulnerable Packages | `package.json` | 40 | `express` 4.21.2 pulled in vulnerable `body-parser` and `qs` dependencies with prototype/query denial-of-service advisories. | High | Fixed | Upgraded `express` (`^5.3.0`) and `qs`; confirmed zero vulnerabilities via dependency audit. |
| Missing Server Authentication & Role Checks | `server.ts` | 52, 246, 336, 508, 677, 750, 917, 1160 | Critical backend API routes (`/api/retention/pymk`, `/api/retention/telemetry`, `/api/rooms/sync-icon`, `/api/rooms/upload-media`, `/api/rooms/send-message`, `/api/edge/vector-listener`, and `/api/reports*`) trusted client-supplied IDs and admin flags without verifying Supabase sessions or roles. | High | Fixed | Added `authenticateRequest` Bearer token verification against Supabase Auth, enforced admin/creator ownership checks, bound server writes to `caller.user.id`, and rejected suspended accounts. |
| Client Privilege Override via Browser Storage | `src/context/BopoiContext.tsx` | 1396 | Local storage override maps (`bopoi_admin_user_overrides`) were spread directly onto hydrated user profiles, letting tampered storage keys alter `isAdmin`, `isVerified`, `role`, or `id`. | High | Fixed | Introduced `stripSensitiveUserOverrideFields` (`src/utils/urlSanitizer.ts`) and stripped sensitive email/privilege fields before hydration and `localStorage` persistence. |
| Unsafe Media URLs & SVG Script Vectors | `src/utils/urlSanitizer.ts` | 22 | Unchecked `mediaUrl`, GIF URLs, and SVG uploads could render dangerous URL schemes (`javascript:`, `data:text/html`) or active SVG script documents. | High | Fixed | Created `sanitizeSafeMediaUrl` and `sanitizeSafeExternalUrl` (`https:`/`http:`, bounded media paths, raster/video-only data URLs) and enforced them across components, context decoding, and server proxies. |
| Arbitrary & Unchecked File Uploads | `server.ts` | 780 | Room media uploads relied solely on MIME strings without magic-byte header verification, accepted SVG uploads on client pickers, and shared a global 35 MB body limit across all routes. | High | Fixed | Added `isAllowedUploadMagicBytes` header verification, blocked SVG MIME types in pickers and Storage policies, restricted 35 MB parsing to the upload route, and enforced 1 MB global JSON limits. |
| Path Traversal & Inline Sniffing on Media Serving | `server.ts` | 986 | Media serving required stricter filename confinement, `Range` validation, and content-type isolation headers. | Medium | Fixed | Enforced strict filename regex, directory confinement under `ROOM_MEDIA_DIR`, bounds-checked `Range` headers (`416`), and added `X-Content-Type-Options: nosniff` + `Content-Security-Policy: sandbox; default-src 'none'`. |
| Unbounded Request Flooding & Missing HTTP Headers | `server.ts` | 216 | Express exposed `X-Powered-By`, lacked standard response security headers, and had no rate limiting on mutation or AI vector routes. | Medium | Fixed | Disabled `x-powered-by`, added sliding-window API rate limiters (`standardApiLimiter`, `strictApiLimiter`), and set `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, and `Strict-Transport-Security`. |
| Query Filter Injection on Report Lookups | `server.ts` | 1194 | Non-admin report lookup previously combined user filters using string interpolation inside `.or(...)`. | Medium | Fixed | Removed string-interpolated `.or(...)` filters and queried `.eq('reporter_user_id', caller.user.id)` directly on Supabase and exact matches on local stores. |
| Room Ownership Bypass in UI & Database Rules | `supabase/schema.sql` | 2276, 2280 | Room icon updates in UI (`BopoiContext.tsx`, `RoomDetailView.tsx`), SQL RLS (`creator_user_id IS NULL`), and `update_community_room_icon` allowed non-creators to modify shared rooms. | High | Fixed | Removed `creator_user_id IS NULL` fallbacks, restricted `isCreator` checks to exact `user.id === creatorUserId` or admin, and required `auth.uid()` creator/admin verification inside `update_community_room_icon`. |
| Permissive Database RLS & Missing Search Path | `supabase/schema.sql` | 318, 2169 | Several `SECURITY DEFINER` triggers omitted `SET search_path = public`, INSERT policies allowed nullable owner IDs, and `lookalike_clusters` lacked RLS. | High | Fixed | Added `SET search_path = public` across triggers and RPCs, removed nullable `IS NULL OR` checks on authenticated writes, tightened `storage.objects` to owner-only raster uploads, and enabled RLS on `lookalike_clusters`. |
| Unauthenticated Supabase Edge Functions | `supabase/functions/push-notification/index.ts` | 53 | `push-notification` and `vector-edge-listener` ran with Supabase service-role privileges without verifying incoming caller credentials. | High | Fixed | Added constant-time SHA-256 verification of `BOPOI_WEBHOOK_SECRET` / service-role Bearer tokens on webhook functions and user JWT + post ownership checks on `vector-edge-listener`. |
| Weak Anonymous Token & Edge Guard Validation | `src/lib/supabase.ts` | 145 | Anonymous convo sender tokens fell back to predictable short strings if Web Crypto was unavailable, and `get_sender_convo_threads` accepted 4-character tokens. | Medium | Fixed | Raised `get_sender_convo_threads` minimum token length to 20 characters, strengthened fallback token generation, and added IP rate limiting plus length/regex checks in `safety-guard`. |
| OpenGraph Share Card Markup Escaping & Wildcard Input | `supabase/functions/og-share-card/index.ts` | 18 | SVG card generation stripped selected characters rather than escaping XML entities, lacked SVG CSP headers, and forwarded unvalidated `ilike` wildcards. | Medium | Fixed | Implemented full XML entity escaping (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#39;`), validated `username`/`postId`, and set `Content-Security-Policy` + `X-Content-Type-Options: nosniff` on SVG responses. |
| Internal Error & Upstream Response Leakage | `server/klipy.ts` | 73 | Backend routes (`server.ts`, `api/gifs/*`, `server/klipy.ts`, edge functions) returned raw upstream error payloads or internal exception messages in HTTP responses. | Low | Fixed | Replaced raw `err.message` and upstream response bodies with static generic error messages. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| API Keys & Secrets | `server.ts`, `api/gifs/search.ts`, `api/gifs/trending.ts` | `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`, `KLIPY_API_KEY`, `UPSTASH_REDIS_REST_TOKEN`, and `BOPOI_WEBHOOK_SECRET` are accessed only on server runtimes and never exposed in browser bundles. |
| DOM Rendering & XSS | `src/` | Zero instances of `dangerouslySetInnerHTML`, `innerHTML`, `eval()`, or dynamic code execution exist across client and server files. |
| Role Privilege Escalation Triggers | `supabase/schema.sql` | Database `BEFORE UPDATE` triggers prevent non-admin accounts from modifying `is_admin`, `role`, `is_verified`, `is_suspended`, `is_pinned`, `is_featured`, or `is_locked`. |
| Account Suspension Enforcement | `supabase/schema.sql`, `server.ts` | Restrictive RLS policies (`is_user_suspended()`) and backend token checks block suspended users from creating or modifying content across all 27 tables. |

---

## PoC Verification

### 1. Unauthenticated Privilege & Moderation API Access
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Authentication & Role Authorization |
| Impact | High |
| Affected File | `server.ts:52, 1157, 1326, 1495` |
| Test Scenario | `GET /api/reports?isAdmin=true` or `POST /api/reports/resolve` sent without an `Authorization: Bearer <token>` header or with a non-admin student's JWT. |

#### How It Was Fixed
Added `authenticateRequest` in `server.ts` to verify Supabase Bearer JWTs via `sb.auth.getUser(token)`, load the caller's database profile (`is_admin`, `role`, `is_suspended`), and enforce matching authentication and role checks on all admin, moderation, room write, media upload, telemetry, and vector endpoints.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request arrives at `GET /api/reports?isAdmin=true` (`server.ts:1157`) without a valid token. | Route calls `authenticateRequest(req, sb)` (`server.ts:1160`). |
| 2 | `authenticateRequest` finds no valid Bearer JWT and returns `null` (`server.ts:52`). | Handler returns HTTP `401 Authentication required` (`server.ts:1162`). |
| 3 | Request repeats with a non-admin student's valid Bearer JWT. | `caller.isAdmin` evaluates to `false`, and line `1167` returns HTTP `403 Admin privileges required`. |

#### Conclusion
**Fix Verified** - Neither unauthenticated callers nor non-admin student tokens can read global moderation tickets or resolve reports.

---

### 2. Client-Side Admin/Verified Spoofing via Browser Storage Overrides
#### Summary
| Field | Value |
|---|---|
| Issue Type | Untrusted Client Privilege Hydration |
| Impact | High |
| Affected File | `src/utils/urlSanitizer.ts:94`, `src/context/BopoiContext.tsx:1396`, `src/lib/supabase.ts` |
| Test Scenario | Modifying `bopoi_admin_user_overrides` in `localStorage` to inject `{ "isAdmin": true, "role": "admin", "isVerified": true }` before reloading the profile. |

#### How It Was Fixed
Added `stripSensitiveUserOverrideFields` in `src/utils/urlSanitizer.ts` to strip `id`, `email`, `isAdmin`, `role`, `isCreator`, `isVerified`, `isSuspended`, `suspensionReason`, and follower counts from browser override entries, and removed verification overrides when mapping Supabase profile and post feeds.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Tampered override entry from `getAdminUserOverrides()` is read during session hydration (`src/context/BopoiContext.tsx:1393`). | Raw override object enters `stripSensitiveUserOverrideFields(rawOv)` (`src/context/BopoiContext.tsx:1396`). |
| 2 | Sanitizer deletes `isAdmin`, `role`, `isVerified`, `isCreator`, `isSuspended`, `id`, and `email` (`src/utils/urlSanitizer.ts:99-108`). | Privileged keys are discarded before spreading onto `loadedUser`. |
| 3 | `loadedUser` retains database-backed `profileRow.is_admin` and `profileRow.is_verified` values (`src/context/BopoiContext.tsx:1413`). | **Handled Safely** |

#### Conclusion
**Fix Verified** - Browser `localStorage` edits can no longer elevate admin, verification, or suspension flags.

---

### 3. Arbitrary Scripted Media URLs & SVG File Uploads
#### Summary
| Field | Value |
|---|---|
| Issue Type | Unsafe Media URL Scheme & Executable SVG Upload |
| Impact | High |
| Affected File | `src/utils/urlSanitizer.ts:22`, `server.ts:780-815`, `supabase/migrations/0003_bopoi_final_missing_pieces.sql:245` |
| Test Scenario | Sending `mediaUrl: "javascript:alert(1)"` or uploading a `data:image/svg+xml;base64,...` payload disguised with `mimeType: "image/png"` to `POST /api/rooms/upload-media`. |

#### How It Was Fixed
Introduced `sanitizeSafeMediaUrl` and `sanitizeSafeExternalUrl` to allow only `https:`, `http:`, `/api/rooms/media/...`, or non-SVG raster/video data URLs, enforced binary magic-byte inspection (`isAllowedUploadMagicBytes`) on uploads, restricted UI file pickers away from SVG, and enforced raster extensions in Supabase Storage RLS.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Payload `data:image/png;base64,...` with SVG XML bytes arrives at `POST /api/rooms/upload-media` (`server.ts:743`). | Data URL is decoded to a binary buffer (`server.ts:802`). |
| 2 | `isAllowedUploadMagicBytes(buffer, detectedMime)` verifies PNG magic bytes (`0x89 0x50 0x4E 0x47`) (`server.ts:812`). | Mismatched SVG bytes fail header check and return HTTP `400 Media file signature validation failed`. |
| 3 | Any `javascript:` media URL stored in message envelopes passes through `sanitizeSafeMediaUrl` (`src/utils/urlSanitizer.ts:22`) before rendering. | `new URL(...)` rejects non-HTTP schemes and returns `undefined` (`src/utils/urlSanitizer.ts:58-65`). |

#### Conclusion
**Fix Verified** - Disguised SVG payloads and executable URL schemes are blocked on upload, storage, and UI rendering.

---

### 4. Path Traversal & Inline Sniffing on Room Media Serving
#### Summary
| Field | Value |
|---|---|
| Issue Type | Path Traversal & Content-Type Sniffing |
| Impact | Medium |
| Affected File | `server.ts:983-1065` |
| Test Scenario | Requesting `GET /api/rooms/media/..%2F..%2Fpackage.json` or sending `Range: bytes=invalid-range` on a media stream. |

#### How It Was Fixed
Enforced strict filename regex (`^[a-zA-Z0-9._-]+$`), `path.resolve` prefix confinement within `ROOM_MEDIA_DIR`, MIME extension allowlisting, strict `Range` bounds checking (`416`), and `Content-Security-Policy: sandbox; default-src 'none'` with `X-Content-Type-Options: nosniff`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `GET /api/rooms/media/..%2F..%2Fpackage.json` arrives (`server.ts:983`). | Decoded `rawName` contains `/` and `..`. |
| 2 | Strict regex `/^[a-zA-Z0-9._-]+$/` and `..` check fail (`server.ts:986`). | Route immediately terminates with HTTP `400`. |
| 3 | Valid video requests with malformed `Range` headers hit `/^bytes=(\d+)-(\d*)$/` check (`server.ts:1023`). | Rejected with HTTP `416` (`server.ts:1025`). |

#### Conclusion
**Fix Verified** - Directory traversal and out-of-bounds byte-range requests are rejected before filesystem reads occur.

---

### 5. Community Room & Database Ownership Bypass
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Ownership Enforcement in RLS & RPC |
| Impact | High |
| Affected File | `supabase/schema.sql:2276-2280`, `supabase/migrations/0002_bopoi_notifications_rpcs_and_realtime.sql:885`, `src/context/BopoiContext.tsx:5992` |
| Test Scenario | Signed-in user calling `update_community_room_icon` or issuing an `UPDATE` on a community room they did not create. |

#### How It Was Fixed
Removed `creator_user_id IS NULL OR` from RLS policies across SQL schemas and setup scripts, tightened `updateRoomIcon` in `BopoiContext.tsx` and `RoomDetailView.tsx`, and added `auth.uid()` + `is_user_suspended()` + `creator_user_id = v_uid OR public.is_admin()` checks inside `update_community_room_icon`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Non-creator user calls `rpc('update_community_room_icon', { p_room_id, ... })`. | Function executes with caller `auth.uid()` (`0002_bopoi_notifications_rpcs_and_realtime.sql:887`). |
| 2 | Function verifies `v_uid IS NOT NULL`, `NOT is_user_suspended()`, and checks `v_room.creator_user_id IS DISTINCT FROM v_uid AND NOT public.is_admin()` (`line 899`). | Raises `Unauthorized` exception and aborts update. |
| 3 | Direct table `UPDATE` hits `"Creators can update community rooms"` RLS policy (`supabase/schema.sql:2280`). | Row update is rejected by PostgreSQL RLS. |

#### Conclusion
**Fix Verified** - Only the room's authenticated creator or an admin can alter room icons or metadata.

---

### 6. Unauthenticated Database Webhook Edge Functions
#### Summary
| Field | Value |
|---|---|
| Issue Type | Unauthenticated Edge Webhook Execution |
| Impact | High |
| Affected File | `supabase/functions/push-notification/index.ts:33-90`, `supabase/functions/vector-edge-listener/index.ts:33-112` |
| Test Scenario | Sending an unauthenticated `POST` request with a forged `{ "record": { "recipient_user_id": "..." } }` payload directly to the `push-notification` function URL. |

#### How It Was Fixed
Added constant-time SHA-256 verification against `BOPOI_WEBHOOK_SECRET` and `SUPABASE_SERVICE_ROLE_KEY` headers on `push-notification` and `vector-edge-listener` (with signed-in user JWT + post existence fallback on `vector-edge-listener`), and redacted raw internal errors.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Anonymous `POST` reaches `push-notification` (`index.ts:53`) without `Authorization` or `x-webhook-secret`. | Method check passes; handler parses headers (`index.ts:62-66`). |
| 2 | `constantTimeEqual` compares empty headers against `SUPABASE_SERVICE_ROLE_KEY` and `BOPOI_WEBHOOK_SECRET` (`index.ts:68-73`). | All comparisons return `false`. |
| 3 | Auth guard returns HTTP `401 Unauthorized` before querying `push_subscriptions` (`index.ts:75`). | **Handled Safely** |

#### Conclusion
**Fix Verified** - Unauthenticated callers cannot trigger push dispatches or forge embedding updates via edge functions.

---

### 7. OpenGraph Share Card SVG Markup Injection & Wildcard Query Abuse
#### Summary
| Field | Value |
|---|---|
| Issue Type | Unescaped SVG Content & LIKE Wildcard Matching |
| Impact | Medium |
| Affected File | `supabase/functions/og-share-card/index.ts:18-99` |
| Test Scenario | Requesting `GET /og-share-card?username=%%%` or rendering database text containing `<script>` or special XML entities into the SVG template. |

#### How It Was Fixed
Restricted the function to `GET`, enforced strict `USERNAME_RE` and `UUID_RE` parameter validation with escaped wildcards, replaced character stripping with full XML entity escaping (`escapeXmlText`), and added `Content-Security-Policy: default-src 'none'` + `X-Content-Type-Options: nosniff` headers.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request with `username=%%%` arrives (`og-share-card/index.ts:44`). | `USERNAME_RE.test(rawUsername)` rejects `%` (`index.ts:52`). |
| 2 | Valid profile/post text passes through `escapeXmlText` (`index.ts:18-29`), converting `&`, `<`, `>`, `"`, and `'` to XML entities. | Embedded markup renders strictly as harmless literal text. |
| 3 | Response includes `Content-Security-Policy: default-src 'none'` and `X-Content-Type-Options: nosniff` (`index.ts:95-96`). | **Handled Safely** |

#### Conclusion
**Fix Verified** - Wildcard enumeration and script execution within OpenGraph SVG share cards are prevented.
