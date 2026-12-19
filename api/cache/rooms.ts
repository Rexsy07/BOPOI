import { handleCachedRooms } from '../../server/cacheHandlers.js';
import type { ApiRequest, ApiResponse } from '../../server/retentionHandlers.js';
import { enforceApiSecurity } from '../../server/security.js';

export const maxDuration = 15;

export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (
    enforceApiSecurity(req, res, {
      allowMethods: 'GET, OPTIONS',
      cacheControl: 'public, s-maxage=15, stale-while-revalidate=120',
    })
  ) {
    return;
  }
  return handleCachedRooms(req, res);
}
