import { handleCheckUsername } from '../../server/authHandlers.js';
import type { ApiRequest, ApiResponse } from '../../server/retentionHandlers.js';
import { enforceApiSecurity } from '../../server/security.js';

export const maxDuration = 15;

export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (enforceApiSecurity(req, res, { allowMethods: 'GET, OPTIONS', cacheControl: 'no-store, private' })) {
    return;
  }
  return handleCheckUsername(req, res);
}
