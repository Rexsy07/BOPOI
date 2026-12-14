// ============================================================================
// SUPABASE EDGE FUNCTION: push-notification
// Path: supabase/functions/push-notification/index.ts
// Triggered by a Supabase Database Webhook on INSERT to `public.notifications`
// ============================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

interface NotificationWebhookPayload {
  type: 'INSERT';
  table: 'notifications';
  schema: 'public';
  record: {
    id: string;
    recipient_user_id: string;
    actor_name: string;
    is_anonymous: boolean;
    type: string;
    title: string;
    body: string;
    target_view: string;
    target_id: string | null;
    metadata: Record<string, unknown>;
    created_at: string;
  };
}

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

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
    const webhookSecret = Deno.env.get('BOPOI_WEBHOOK_SECRET') || '';
    if (!supabaseUrl || !supabaseServiceKey) {
      return new Response(JSON.stringify({ ok: false, error: 'Server configuration missing' }), {
        status: 503,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const authHeader = req.headers.get('authorization') || '';
    const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';
    const headerSecret = (req.headers.get('x-webhook-secret') || '').trim();

    const [matchesServiceKey, matchesBearerWebhook, matchesHeaderWebhook] = await Promise.all([
      constantTimeEqual(bearerToken, supabaseServiceKey),
      webhookSecret ? constantTimeEqual(bearerToken, webhookSecret) : Promise.resolve(false),
      webhookSecret ? constantTimeEqual(headerSecret, webhookSecret) : Promise.resolve(false),
    ]);

    if (!matchesServiceKey && !matchesBearerWebhook && !matchesHeaderWebhook) {
      return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const payload = (await req.json()) as NotificationWebhookPayload;
    const notification = payload?.record;

    if (!notification || !notification.recipient_user_id) {
      return new Response(JSON.stringify({ ok: false, reason: 'Missing notification record' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Fetch all registered Web Push / mobile push subscriptions for this recipient
    const { data: subscriptions, error } = await supabase
      .from('push_subscriptions')
      .select('id, endpoint, p256dh, auth')
      .eq('user_id', notification.recipient_user_id);

    if (error) {
      throw error;
    }

    const deepLinkUrl = notification.target_id
      ? `/?view=${encodeURIComponent(notification.target_view)}&id=${encodeURIComponent(notification.target_id)}`
      : `/?view=${encodeURIComponent(notification.target_view)}`;

    return new Response(
      JSON.stringify({
        ok: true,
        notificationId: notification.id,
        recipientUserId: notification.recipient_user_id,
        devicesTargeted: subscriptions?.length ?? 0,
        pushPayload: {
          title: notification.title,
          body: notification.body,
          url: deepLinkUrl,
          type: notification.type,
        },
      }),
      {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    );
  } catch (err) {
    console.error('[push-notification] Dispatch failed:', err instanceof Error ? err.message : String(err));
    return new Response(
      JSON.stringify({ ok: false, error: 'Push notification dispatch failed' }),
      {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    );
  }
});
