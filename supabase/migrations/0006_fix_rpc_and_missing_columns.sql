-- ============================================================================
-- 0006_fix_rpc_and_missing_columns.sql
-- Tailored to live schema:
--   - community_rooms already has is_locked & is_featured (app no longer selects updated_at)
--   - profiles already has role, is_admin, user_embedding, interest_tags, faculty_id
--   - social_posts already has post_embedding, impressions_count, clicks_count, etc.
-- Run Step A and Step B separately in Supabase SQL Editor to avoid multi-table DDL locks.
-- ============================================================================

-- ============================================================================
-- STEP A: Add missing AI columns on social_posts (single-table DDL)
-- ============================================================================
ALTER TABLE public.social_posts
  ADD COLUMN IF NOT EXISTS ai_category text,
  ADD COLUMN IF NOT EXISTS ai_tags text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS ai_quality_multiplier real,
  ADD COLUMN IF NOT EXISTS ai_safety_risk real;

-- Optional: uncomment only if you also want updated_at on community_rooms (run alone)
-- ALTER TABLE public.community_rooms ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- ============================================================================
-- STEP B: Fix 42804 in get_personalized_candidates & prevent 40P01 room deadlocks
-- ============================================================================
DROP FUNCTION IF EXISTS public.get_personalized_candidates(vector(768), integer);
CREATE OR REPLACE FUNCTION public.get_personalized_candidates(
  p_user_embedding vector(768),
  p_limit integer DEFAULT 300
)
RETURNS TABLE (
  id uuid,
  author_user_id uuid,
  author_name text,
  author_username text,
  author_avatar text,
  author_campus text,
  author_is_verified boolean,
  type text,
  category text,
  title text,
  content text,
  hashtags text[],
  likes_count integer,
  comments_count integer,
  shares_count integer,
  created_at timestamp with time zone,
  is_featured boolean,
  is_pinned boolean,
  impressions_count integer,
  clicks_count integer,
  ai_category text,
  ai_tags text[],
  ai_quality_multiplier real,
  cosine_similarity float
) AS $$
BEGIN
  RETURN QUERY
  SELECT
    sp.id,
    sp.author_user_id,
    sp.author_name,
    sp.author_username,
    sp.author_avatar,
    sp.author_campus,
    COALESCE(sp.author_is_verified, false) AS author_is_verified,
    sp.type::text AS type,
    sp.category,
    sp.title,
    sp.content,
    sp.hashtags,
    sp.likes_count,
    sp.comments_count,
    sp.shares_count,
    sp.created_at,
    COALESCE(sp.is_featured, false) AS is_featured,
    COALESCE(sp.is_pinned, false) AS is_pinned,
    COALESCE(sp.impressions_count, 0) AS impressions_count,
    COALESCE(sp.clicks_count, 0) AS clicks_count,
    sp.ai_category,
    COALESCE(sp.ai_tags, '{}'::text[]) AS ai_tags,
    sp.ai_quality_multiplier,
    CASE
      WHEN sp.post_embedding IS NOT NULL AND p_user_embedding IS NOT NULL
        THEN (1 - (sp.post_embedding <=> p_user_embedding))::float
      ELSE 0.5::float
    END AS cosine_similarity
  FROM
    public.social_posts sp
  ORDER BY
    CASE
      WHEN sp.post_embedding IS NOT NULL AND p_user_embedding IS NOT NULL
        THEN (sp.post_embedding <=> p_user_embedding)
      ELSE 0.5
    END ASC,
    sp.created_at DESC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 300), 1), 300);
END;
$$ LANGUAGE plpgsql STABLE SET search_path = public;

CREATE OR REPLACE FUNCTION public.sync_room_members_count()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  target_room_id uuid;
  exact_count integer;
BEGIN
  target_room_id := COALESCE(NEW.room_id, OLD.room_id);
  SELECT GREATEST(1, COUNT(DISTINCT u_id)::int)
  INTO exact_count
  FROM (
    SELECT rm.user_id AS u_id FROM public.room_memberships rm WHERE rm.room_id = target_room_id
    UNION
    SELECT cr.creator_user_id AS u_id FROM public.community_rooms cr WHERE cr.id = target_room_id AND cr.creator_user_id IS NOT NULL
  ) combined_members;

  UPDATE public.community_rooms
  SET members_count = exact_count
  WHERE id = target_room_id
    AND members_count IS DISTINCT FROM exact_count;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_room_online_count()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  target_room_id uuid;
  active_cnt integer;
BEGIN
  target_room_id := COALESCE(NEW.room_id, OLD.room_id);

  SELECT GREATEST(1, COUNT(*)::int)
  INTO active_cnt
  FROM public.room_presence
  WHERE room_id = target_room_id
    AND last_seen_at >= (now() - interval '2 minutes');

  UPDATE public.community_rooms
  SET online_count = active_cnt
  WHERE id = target_room_id
    AND online_count IS DISTINCT FROM active_cnt;

  RETURN NULL;
END;
$$;

DROP FUNCTION IF EXISTS public.room_presence_heartbeat(uuid);
CREATE OR REPLACE FUNCTION public.room_presence_heartbeat(p_room_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_online integer;
BEGIN
  IF v_uid IS NOT NULL THEN
    INSERT INTO public.room_presence (room_id, user_id, last_seen_at)
    VALUES (p_room_id, v_uid, now())
    ON CONFLICT (room_id, user_id)
    DO UPDATE SET last_seen_at = now();
  END IF;

  SELECT GREATEST(1, COUNT(*)::int) INTO v_online
  FROM public.room_presence
  WHERE room_id = p_room_id
    AND last_seen_at >= now() - interval '2 minutes';

  UPDATE public.community_rooms
  SET online_count = v_online
  WHERE id = p_room_id
    AND online_count IS DISTINCT FROM v_online;

  RETURN v_online;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_personalized_candidates(vector(768), integer) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.room_presence_heartbeat(uuid) TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
