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

    const { q, page, per_page: perPage, customer_id: customerId } = parsed.data;
    const cleanQ = q.trim();

    const result = await fetchKlipyCatalog({
      mode: cleanQ ? 'search' : 'trending',
      q: cleanQ,
      page,
      perPage,
      customerId,
    });

    res.setHeader(
      'Cache-Control',
      result.ok ? 'public, s-maxage=120, stale-while-revalidate=240' : 'no-store'
    );
    res.status(result.status).json(result);
  } catch (err) {
    logServerError('api:gifs:search', 'Unhandled GIF search handler error', err);
    res.setHeader('Cache-Control', 'no-store');
    res.status(500).json({
      ok: false,
      configured: Boolean((process.env.KLIPY_API_KEY || '').trim()),
      error: 'Failed to search GIFs',
      items: [],
      hasNext: false,
    });
  }
}
