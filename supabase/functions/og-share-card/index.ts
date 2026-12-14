// ============================================================================
// SUPABASE EDGE FUNCTION: og-share-card
// Path: supabase/functions/og-share-card/index.ts
// Generates dynamic OpenGraph SVG/HTML cards for /u/:username public ask links
// and shared campus posts/polls on WhatsApp, Instagram, and X.
// ============================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const USERNAME_RE = /^[a-zA-Z0-9_.]{1,40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function escapeXmlText(input: string, maxLen: number): string {
  return String(input || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .trim()
    .slice(0, maxLen)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  try {
    const url = new URL(req.url);
    const rawUsername = (url.searchParams.get('username') || '').replace(/^@/, '').trim();
    const rawPostId = (url.searchParams.get('postId') || '').trim();

    const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY') || '';
    if (!supabaseUrl || !supabaseAnonKey) {
      return new Response(JSON.stringify({ error: 'Share card backend unconfigured' }), {
        status: 503,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    const supabase = createClient(supabaseUrl, supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    let title = 'Bopoi — Campus Confessions, Polls & Anonymous Q&A';
    let subtitle = 'Send anonymous messages, vote on live polls, and join campus rooms.';
    let badge = 'BOPOI CAMPUS';

    if (rawUsername && USERNAME_RE.test(rawUsername)) {
      const escapedUsername = rawUsername.replace(/[%_\\]/g, '\\$&');
      const { data: profile } = await supabase
        .from('profiles')
        .select('display_name, username, campus, custom_prompt')
        .ilike('username', escapedUsername)
        .maybeSingle();

      if (profile) {
        title = `Ask ${profile.display_name} (@${profile.username}) anonymously`;
        subtitle = profile.custom_prompt || 'Send me an anonymous message on Bopoi — 100% secret!';
        badge = profile.campus || 'BOPOI ANONYMOUS LINK';
      }
    } else if (rawPostId && UUID_RE.test(rawPostId)) {
      const { data: post } = await supabase
        .from('social_posts')
        .select('type, title, content, author_name, is_anonymous, category')
        .eq('id', rawPostId)
        .maybeSingle();

      if (post) {
        title = post.title || String(post.content || '').slice(0, 72);
        subtitle = String(post.content || '').slice(0, 140);
        badge = `${(post.type || 'POST').toUpperCase()} • ${post.category || 'CAMPUS'}`;
      }
    }

    const safeBadge = escapeXmlText(badge, 48);
    const safeTitle = escapeXmlText(title, 42);
    const safeSubtitle = escapeXmlText(subtitle, 68);

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
      <defs>
        <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#5420F5" />
          <stop offset="55%" stop-color="#3B12B5" />
          <stop offset="100%" stop-color="#191525" />
        </linearGradient>
      </defs>
      <rect width="1200" height="630" fill="url(#bg)" rx="32" />
      <rect x="64" y="64" width="1072" height="502" rx="36" fill="rgba(255,255,255,0.08)" stroke="rgba(255,255,255,0.18)" stroke-width="2" />
      <text x="116" y="150" fill="#DDD6FE" font-family="Plus Jakarta Sans, sans-serif" font-size="24" font-weight="800" letter-spacing="3">${safeBadge}</text>
      <text x="116" y="260" fill="#FFFFFF" font-family="Plus Jakarta Sans, sans-serif" font-size="52" font-weight="800">${safeTitle}</text>
      <text x="116" y="345" fill="#E9D5FF" font-family="Plus Jakarta Sans, sans-serif" font-size="30" font-weight="500">${safeSubtitle}</text>
      <text x="116" y="505" fill="#FFFFFF" font-family="Plus Jakarta Sans, sans-serif" font-size="26" font-weight="700">bopoi.app • 100% Anonymous Campus Network</text>
    </svg>`;

    return new Response(svg, {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
        'Cache-Control': 'public, max-age=3600',
      },
    });
  } catch (err) {
    console.error('[og-share-card] Generation error:', err instanceof Error ? err.message : String(err));
    return new Response(JSON.stringify({ error: 'Unable to generate share card' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
