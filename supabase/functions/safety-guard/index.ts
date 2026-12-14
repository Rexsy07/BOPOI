// ============================================================================
// SUPABASE EDGE FUNCTION: safety-guard
// Path: supabase/functions/safety-guard/index.ts
// Validates anonymous message rate limits, blocked sender hashes, and hidden
// words before calling public.send_anonymous_message RPC.
// ============================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const USERNAME_RE = /^[a-zA-Z0-9_.]{1,40}$/;
const ipRateWindows = new Map<string, number[]>();

function isRateLimited(key: string, maxRequests = 25, windowMs = 10 * 60 * 1000): boolean {
  const now = Date.now();
  const timestamps = (ipRateWindows.get(key) || []).filter((ts) => now - ts < windowMs);
  if (timestamps.length >= maxRequests) {
    ipRateWindows.set(key, timestamps);
    return true;
  }
  timestamps.push(now);
  ipRateWindows.set(key, timestamps);
  if (ipRateWindows.size > 2000) {
    for (const [k, v] of ipRateWindows.entries()) {
      if (v.every((ts) => now - ts >= windowMs)) ipRateWindows.delete(k);
    }
  }
  return false;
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
    if (!supabaseUrl || !supabaseServiceKey) {
      return new Response(JSON.stringify({ ok: false, error: 'Backend configuration missing.' }), {
        status: 503,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    const supabase = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { recipientUsername, text, senderToken } = await req.json();
    const cleanUsername = String(recipientUsername || '').replace(/^@/, '').trim();
    const cleanText = String(text || '').trim();
    const cleanSenderToken =
      typeof senderToken === 'string' && senderToken.trim().length >= 20 && senderToken.trim().length <= 128
        ? senderToken.trim()
        : '';

    if (!cleanUsername || !USERNAME_RE.test(cleanUsername)) {
      return new Response(
        JSON.stringify({ ok: false, error: 'Invalid recipient username.' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (cleanText.length < 2 || cleanText.length > 2000) {
      return new Response(
        JSON.stringify({ ok: false, error: 'Message must be between 2 and 2000 characters.' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Hash client IP + senderToken so recipient can block abusive anonymous senders without exposing their IP
    const rawIp = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'anon-ip';
    const clientIp = rawIp.replace(/[^a-fA-F0-9.:]/g, '').slice(0, 64) || 'anon-ip';
    const encoder = new TextEncoder();
    const ipHashBuf = await crypto.subtle.digest('SHA-256', encoder.encode(clientIp));
    const ipRateKey = Array.from(new Uint8Array(ipHashBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
      .slice(0, 24);

    if (isRateLimited(ipRateKey)) {
      return new Response(
        JSON.stringify({ ok: false, error: 'Too many messages sent. Please try again later.' }),
        { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const hashBuffer = await crypto.subtle.digest(
      'SHA-256',
      encoder.encode(`${clientIp}:${cleanSenderToken || 'anon'}`)
    );
    const senderFingerprint = Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
      .slice(0, 24);

    // Look up recipient and safety settings (use escaped exact match)
    const escapedUsername = cleanUsername.replace(/[%_\\]/g, '\\$&');
    const { data: recipient } = await supabase
      .from('profiles')
      .select('id, username, link_active, is_suspended')
      .ilike('username', escapedUsername)
      .maybeSingle();

    if (!recipient) {
      return new Response(
        JSON.stringify({ ok: false, error: 'Recipient not found.' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (!recipient.link_active || recipient.is_suspended) {
      return new Response(
        JSON.stringify({ ok: false, error: 'This student has paused their anonymous link.' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const { data: safety } = await supabase
      .from('user_safety_settings')
      .select('hidden_words, blocked_senders')
      .eq('user_id', recipient.id)
      .maybeSingle();

    if (
      safety?.blocked_senders?.includes(senderFingerprint) ||
      (cleanSenderToken && safety?.blocked_senders?.includes(cleanSenderToken))
    ) {
      return new Response(
        JSON.stringify({ ok: false, error: 'You cannot send messages to this link.' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const lowerText = cleanText.toLowerCase();
    const blockedWord = (safety?.hidden_words || []).find(
      (w: string) => w && lowerText.includes(w.toLowerCase().trim())
    );
    if (blockedWord) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: "Message blocked by the recipient's hidden words safety filter.",
        }),
        { status: 422, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const { data: inserted, error: insertErr } = await supabase
      .from('anonymous_messages')
      .insert({
        recipient_user_id: recipient.id,
        recipient_username: recipient.username,
        sender_token: cleanSenderToken || senderFingerprint,
        text: cleanText,
      })
      .select('id, created_at')
      .maybeSingle();

    if (insertErr || !inserted) throw insertErr || new Error('Insert returned no row');

    return new Response(
      JSON.stringify({ ok: true, messageId: inserted.id, createdAt: inserted.created_at }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (err) {
    console.error('[safety-guard] Failed processing anonymous message:', err instanceof Error ? err.message : String(err));
    return new Response(
      JSON.stringify({ ok: false, error: 'Unable to send anonymous message.' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
