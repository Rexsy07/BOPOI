import { handleCachedProfiles } from '../../server/cacheHandlers.js';
import type { ApiRequest, ApiResponse } from '../../server/retentionHandlers.js';
import { enforceApiSecurity } from '../../server/security.js';

export const maxDuration = 15;

export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (
    enforceApiSecurity(req, res, {
      allowMethods: 'GET, OPTIONS',
      cacheControl: 'public, s-maxage=60, stale-while-revalidate=300',
    })
  ) {
    return;
  }
  return handleCachedProfiles(req, res);
}
