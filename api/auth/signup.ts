import { handleAnonymousSignup } from '../../server/authHandlers.js';
import type { ApiRequest, ApiResponse } from '../../server/retentionHandlers.js';

export default async function handler(req: ApiRequest, res: ApiResponse) {
  return handleAnonymousSignup(req, res);
}
