import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

/**
 * Supabase Edge Function: vector-edge-listener
 * Triggered via Supabase Database Webhook (INSERT on public.social_posts)
 * or direct invocation to compute 768-dim Gemini embeddings automatically.
 */
async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  if (!a || !b) return false;
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) {
    diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  }
  return diff === 0;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
    const webhookSecret = Deno.env.get('BOPOI_WEBHOOK_SECRET') || '';

    const authHeader = req.headers.get('authorization') || '';
    const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';
    const headerSecret = (req.headers.get('x-webhook-secret') || '').trim();

    const [matchesServiceKey, matchesBearerWebhook, matchesHeaderWebhook] = await Promise.all([
      supabaseServiceKey ? constantTimeEqual(bearerToken, supabaseServiceKey) : Promise.resolve(false),
      webhookSecret ? constantTimeEqual(bearerToken, webhookSecret) : Promise.resolve(false),
      webhookSecret ? constantTimeEqual(headerSecret, webhookSecret) : Promise.resolve(false),
    ]);

    const isWebhookAuthorized = matchesServiceKey || matchesBearerWebhook || matchesHeaderWebhook;
    let verifiedUserId: string | null = null;

    if (!isWebhookAuthorized) {
      if (!bearerToken || !supabaseUrl || !supabaseServiceKey) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey);
      const { data: authData, error: authError } = await supabaseAdmin.auth.getUser(bearerToken);
      if (authError || !authData?.user) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      const { data: callerProfile } = await supabaseAdmin
        .from('profiles')
        .select('is_suspended')
        .eq('id', authData.user.id)
        .maybeSingle();
      if (callerProfile?.is_suspended) {
        return new Response(JSON.stringify({ error: 'Account suspended' }), {
          status: 403,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      verifiedUserId = authData.user.id;
    }

    const body = await req.json();
    const record = body?.record || body;
    const postId = typeof record?.id === 'string' ? record.id : typeof record?.postId === 'string' ? record.postId : '';
    const content = typeof record?.content === 'string' ? record.content : typeof record?.text === 'string' ? record.text : '';

    if (!postId || !UUID_RE.test(postId) || !content.trim()) {
      return new Response(
        JSON.stringify({ error: 'Missing valid postId or content in payload' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (supabaseUrl && supabaseServiceKey) {
      const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey);
      const { data: postRow } = await supabaseAdmin
        .from('social_posts')
        .select('id, author_user_id, post_embedding')
        .eq('id', postId)
        .maybeSingle();

      if (!postRow) {
        return new Response(JSON.stringify({ error: 'Post not found' }), {
          status: 404,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      if (!isWebhookAuthorized && verifiedUserId && postRow.author_user_id !== verifiedUserId && postRow.post_embedding) {
        return new Response(JSON.stringify({ error: 'Forbidden' }), {
          status: 403,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    const geminiApiKey = Deno.env.get('GEMINI_API_KEY') || '';

    const compositeText = [
      record.type ? `Type: ${String(record.type).slice(0, 40)}` : '',
      record.category ? `Category: ${String(record.category).slice(0, 60)}` : '',
      record.title ? `Title: ${String(record.title).slice(0, 200)}` : '',
      `Content: ${content.slice(0, 2500)}`,
      Array.isArray(record.hashtags) ? `Tags: ${record.hashtags.slice(0, 20).join(' ')}` : '',
    ]
      .filter(Boolean)
      .join(' | ')
      .replace(/<\s*\/?\s*(system|assistant|developer|instruction|tool_call)\s*>/gi, '')
      .slice(0, 3000);

    let embedding: number[] = [];
    let aiStatus: 'ok' | 'unconfigured' | 'rate_limited' | 'auth_error' | 'degraded' =
      geminiApiKey ? 'degraded' : 'unconfigured';

    if (geminiApiKey) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const geminiRes = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:embedContent?key=${geminiApiKey}`,
            {
              method: 'POST',
              signal: AbortSignal.timeout(8_500),
              headers: {
                'Content-Type': 'application/json',
                'User-Agent': 'aistudio-build',
              },
              body: JSON.stringify({
                model: 'models/gemini-embedding-2',
                content: { parts: [{ text: compositeText }] },
                outputDimensionality: 768,
              }),
            }
          );

          if (geminiRes.ok) {
            const geminiData = await geminiRes.json();
            if (Array.isArray(geminiData?.embedding?.values) && geminiData.embedding.values.length > 0) {
              embedding = geminiData.embedding.values.slice(0, 768);
              aiStatus = 'ok';
              break;
            }
          } else {
            if (geminiRes.status === 401 || geminiRes.status === 403) {
              aiStatus = 'auth_error';
              console.error('[vector-edge-listener] Gemini API key authorization failed:', geminiRes.status);
              break;
            }
            if (geminiRes.status === 429) {
              aiStatus = 'rate_limited';
            }
            const retryable = geminiRes.status === 429 || geminiRes.status >= 500;
            console.warn('[vector-edge-listener] Gemini upstream error:', geminiRes.status, { attempt: attempt + 1 });
            if (retryable && attempt < 2) {
              const jitter = Math.floor(Math.random() * 250);
              await new Promise((r) => setTimeout(r, 350 * Math.pow(2, attempt) + jitter));
              continue;
            }
            break;
          }
        } catch (geminiErr) {
          console.warn(
            '[vector-edge-listener] Gemini fetch exception:',
            geminiErr instanceof Error ? geminiErr.message : String(geminiErr)
          );
          if (attempt < 2) {
            const jitter = Math.floor(Math.random() * 250);
            await new Promise((r) => setTimeout(r, 350 * Math.pow(2, attempt) + jitter));
            continue;
          }
        }
      }
    }

    if (embedding.length === 0) {
      embedding = new Array(768).fill(0).map((_, i) => Math.sin(i + compositeText.length) * 0.03);
    }

    if (supabaseUrl && supabaseServiceKey) {
      const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey);
      const { error: persistErr } = await supabaseAdmin
        .from('social_posts')
        .update({ post_embedding: `[${embedding.join(',')}]` })
        .eq('id', postId);
      if (persistErr) {
        console.warn('[vector-edge-listener] Failed persisting embedding:', persistErr.message);
      }
    }

    return new Response(
      JSON.stringify({
        ok: true,
        postId,
        aiStatus,
        dimensions: embedding.length,
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (err) {
    console.error('[vector-edge-listener] Edge vector generation failed:', err instanceof Error ? err.message : String(err));
    return new Response(
      JSON.stringify({ error: 'Edge vector generation failed' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
