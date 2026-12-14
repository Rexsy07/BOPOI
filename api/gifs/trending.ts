import { fetchKlipyCatalog } from '../../server/klipy.js';
import type { ApiRequest, ApiResponse } from '../../server/retentionHandlers.js';
import { enforceApiSecurity } from '../../server/security.js';
import { gifQuerySchema, validateQueryParams } from '../../server/validation.js';
import { getServerEnv } from '../../src/server/env.js';
import { logServerError } from '../../src/server/logger.js';

export const maxDuration = 15;

export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (enforceApiSecurity(req, res, { allowMethods: 'GET, OPTIONS' })) {
    return;
  }

  if (req.method && req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ ok: false, error: 'Method not allowed', items: [] });
    return;
  }

  try {
    const env = getServerEnv();
    const parsed = validateQueryParams(req.query, gifQuerySchema);
    if (!parsed.ok) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(400).json({
        ok: false,
        configured: Boolean(env.KLIPY_API_KEY),
        error: parsed.error,
        items: [],
        hasNext: false,
      });
      return;
    }

    const { page, per_page: perPage, customer_id: customerId } = parsed.data;

    const result = await fetchKlipyCatalog({
      mode: 'trending',
      page,
      perPage,
      customerId,
    });

    res.setHeader(
      'Cache-Control',
      result.ok ? 'public, s-maxage=180, stale-while-revalidate=300' : 'no-store'
    );
    res.status(result.status).json(result);
  } catch (err) {
    logServerError('api:gifs:trending', 'Unhandled trending GIF handler error', err);
    res.setHeader('Cache-Control', 'no-store');
    res.status(500).json({
      ok: false,
      configured: Boolean((process.env.KLIPY_API_KEY || '').trim()),
      error: 'Failed to fetch trending GIFs',
      items: [],
      hasNext: false,
    });
  }
}
