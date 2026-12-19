import { handleCacheInvalidate } from '../../server/cacheHandlers.js';
import type { ApiRequest, ApiResponse } from '../../server/retentionHandlers.js';
import { enforceApiSecurity } from '../../server/security.js';

export const maxDuration = 15;

export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (enforceApiSecurity(req, res, { allowMethods: 'POST, OPTIONS', cacheControl: 'no-store, private' })) {
    return;
  }
  return handleCacheInvalidate(req, res);
}
