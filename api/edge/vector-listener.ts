import {
  handleVectorListener,
  type ApiRequest,
  type ApiResponse,
} from '../../server/retentionHandlers.js';
import { enforceApiSecurity } from '../../server/security.js';

export const maxDuration = 30;

export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (enforceApiSecurity(req, res, { allowMethods: 'POST, OPTIONS', cacheControl: 'no-store, private' })) {
    return;
  }
  return handleVectorListener(req, res);
}
