-- ============================================================================
-- 0005_supabase_resilience_rls_and_indexes.sql
-- Phase 2 SRE Hardening:
--   1. Privilege escalation lock on moderation_reports updates by reporters
--   2. Server-side anonymous_messages safety enforcement trigger (no filter bypass)
--   3. Elimination of N+1 loops in notification triggers (set-based fanout)
--   4. Safe single-username login email resolution RPC (avoids bulk email reads)
--   5. Missing foreign-key & composite query indexes for pool/load resilience
-- ============================================================================

-- 1. Ensure optional UI/moderation columns exist consistently across environments
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'student',
  ADD COLUMN IF NOT EXISTS is_admin boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_suspended boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS suspension_reason text,
  ADD COLUMN IF NOT EXISTS onboarding_completed boolean NOT NULL DEFAULT true;

ALTER TABLE public.social_posts
  ADD COLUMN IF NOT EXISTS author_is_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_pinned boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_featured boolean NOT NULL DEFAULT false;

-- 2. Lock down moderation_reports UPDATE columns when edited by non-admin reporter
CREATE OR REPLACE FUNCTION public.prevent_report_privilege_escalation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NOT public.is_admin() THEN
    IF OLD.status <> 'pending' THEN
      RAISE EXCEPTION 'Unauthorized: Cannot modify a closed moderation ticket';
    END IF;
    NEW.id := OLD.id;
    NEW.reporter_user_id := OLD.reporter_user_id;
    NEW.reporter_username := OLD.reporter_username;
    NEW.target_type := OLD.target_type;
    NEW.target_id := OLD.target_id;
    NEW.reason := OLD.reason;
    NEW.status := OLD.status;
    NEW.resolved_by := OLD.resolved_by;
    NEW.resolved_at := OLD.resolved_at;
    NEW.created_at := OLD.created_at;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_report_privilege_escalation ON public.moderation_reports;
CREATE TRIGGER trg_prevent_report_privilege_escalation
  BEFORE UPDATE ON public.moderation_reports
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_report_privilege_escalation();

-- 3. Enforce recipient link_active, suspension, blocked_senders, and hidden_words
-- even on direct inserts to anonymous_messages (blocks RPC bypasses while keeping
-- self-seeded onboarding icebreakers working cleanly)
CREATE OR REPLACE FUNCTION public.enforce_anonymous_message_safety()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_link_active boolean;
  v_is_suspended boolean;
  v_blocked_senders text[];
  v_hidden_words text[];
  v_global_blocked text[];
  v_word text;
  v_lower_text text;
BEGIN
  IF NEW.text IS NULL OR LENGTH(TRIM(NEW.text)) = 0 THEN
    RAISE EXCEPTION 'Message text cannot be empty';
  END IF;

  IF LENGTH(TRIM(NEW.text)) > 2000 THEN
    RAISE EXCEPTION 'Message exceeds maximum allowed length';
  END IF;

  SELECT link_active, is_suspended
  INTO v_link_active, v_is_suspended
  FROM public.profiles
  WHERE id = NEW.recipient_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Recipient profile does not exist';
  END IF;

  -- Allow self-seeded cold-start onboarding icebreakers for own inbox
  IF auth.uid() IS NOT NULL AND auth.uid() = NEW.recipient_user_id THEN
    RETURN NEW;
  END IF;

  IF v_is_suspended = true OR v_link_active = false THEN
    RAISE EXCEPTION 'Recipient link is currently paused or unavailable';
  END IF;

  SELECT COALESCE(blocked_senders, '{}'::text[]), COALESCE(hidden_words, '{}'::text[])
  INTO v_blocked_senders, v_hidden_words
  FROM public.user_safety_settings
  WHERE user_id = NEW.recipient_user_id;

  IF NEW.sender_token IS NOT NULL AND v_blocked_senders IS NOT NULL AND NEW.sender_token = ANY(v_blocked_senders) THEN
    RAISE EXCEPTION 'Sender is blocked by recipient';
  END IF;

  v_lower_text := LOWER(TRIM(NEW.text));

  IF v_hidden_words IS NOT NULL THEN
    FOREACH v_word IN ARRAY v_hidden_words LOOP
      IF LENGTH(TRIM(v_word)) > 0 AND POSITION(LOWER(TRIM(v_word)) IN v_lower_text) > 0 THEN
        RAISE EXCEPTION 'Message contains words filtered by the recipient';
      END IF;
    END LOOP;
  END IF;

  SELECT COALESCE(global_blocked_words, '{}'::text[])
  INTO v_global_blocked
  FROM public.platform_settings
  WHERE id = 'global';

  IF v_global_blocked IS NOT NULL THEN
    FOREACH v_word IN ARRAY v_global_blocked LOOP
      IF LENGTH(TRIM(v_word)) > 0 AND POSITION(LOWER(TRIM(v_word)) IN v_lower_text) > 0 THEN
        RAISE EXCEPTION 'Message contains prohibited platform keywords';
      END IF;
    END LOOP;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_anonymous_message_safety ON public.anonymous_messages;
CREATE TRIGGER trg_enforce_anonymous_message_safety
  BEFORE INSERT ON public.anonymous_messages
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_anonymous_message_safety();

-- 4. Eliminate N+1 row-by-row trigger loops on social_posts and message_answers
CREATE OR REPLACE FUNCTION public.notify_on_social_post_created()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_target_view text;
  v_notified_ids uuid[];
BEGIN
  v_target_view := CASE WHEN NEW.type::text = 'poll' THEN 'poll-detail' ELSE 'post-detail' END;

  -- Set-based @mention notifications (capped at 10 distinct users to prevent mention-bomb DoS)
  WITH raw_mentions AS (
    SELECT DISTINCT LOWER((regexp_matches(COALESCE(NEW.title, '') || ' ' || COALESCE(NEW.content, ''), '@([a-zA-Z0-9_]+)', 'g'))[1]) AS uname
    LIMIT 10
  ),
  matched_users AS (
    SELECT p.id
    FROM raw_mentions m
    JOIN public.profiles p ON LOWER(p.username) = m.uname
    WHERE p.id IS DISTINCT FROM NEW.author_user_id
  ),
  inserted_mentions AS (
    INSERT INTO public.notifications (
      recipient_user_id,
      actor_user_id,
      actor_name,
      actor_username,
      actor_avatar,
      is_anonymous,
      type,
      title,
      body,
      target_view,
      target_id,
      is_read
    )
    SELECT
      mu.id,
      CASE WHEN NEW.is_anonymous THEN NULL ELSE NEW.author_user_id END,
      CASE WHEN NEW.is_anonymous THEN 'Anonymous Student' ELSE NEW.author_name END,
      CASE WHEN NEW.is_anonymous THEN NULL ELSE NEW.author_username END,
      CASE WHEN NEW.is_anonymous THEN NULL ELSE NEW.author_avatar END,
      COALESCE(NEW.is_anonymous, false),
      'user_mentioned',
      'You Were Mentioned in a ' || INITCAP(NEW.type::text) || ' 📣',
      LEFT((CASE WHEN NEW.is_anonymous THEN 'An anonymous student' ELSE '@' || NEW.author_username END) || ' mentioned you: "' || LEFT(NEW.content, 110) || '"', 240),
      v_target_view,
      NEW.id::text,
      false
    FROM matched_users mu
    RETURNING recipient_user_id
  )
  SELECT COALESCE(array_agg(recipient_user_id), ARRAY[]::uuid[])
  INTO v_notified_ids
  FROM inserted_mentions;

  -- Set-based follower fanout (capped at 2000 per insert so celebrity accounts never stall transactions)
  IF NOT COALESCE(NEW.is_anonymous, false) AND NEW.author_user_id IS NOT NULL THEN
    INSERT INTO public.notifications (
      recipient_user_id,
      actor_user_id,
      actor_name,
      actor_username,
      actor_avatar,
      is_anonymous,
      type,
      title,
      body,
      target_view,
      target_id,
      is_read
    )
    SELECT
      uf.follower_id,
      NEW.author_user_id,
      NEW.author_name,
      NEW.author_username,
      NEW.author_avatar,
      false,
      'new_post_from_following',
      '@' || NEW.author_username || ' posted a new ' || NEW.type::text || ' ✨',
      LEFT('"' || LEFT(COALESCE(NEW.title, NEW.content), 120) || '"', 240),
      v_target_view,
      NEW.id::text,
      false
    FROM public.user_follows uf
    WHERE uf.following_id = NEW.author_user_id
      AND NOT (uf.follower_id = ANY(COALESCE(v_notified_ids, ARRAY[]::uuid[])))
    LIMIT 2000;
  END IF;

  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.notify_on_answer_published()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_msg public.anonymous_messages%ROWTYPE;
BEGIN
  IF NEW.is_draft = true THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND OLD.is_draft = false THEN RETURN NULL; END IF;

  SELECT * INTO v_msg FROM public.anonymous_messages WHERE id = NEW.message_id;

  IF v_msg.sender_user_id IS NOT NULL AND v_msg.sender_user_id IS DISTINCT FROM NEW.author_user_id THEN
    PERFORM public.create_app_notification(
      v_msg.sender_user_id,
      NEW.author_user_id,
      NEW.author_display_name,
      NEW.author_username,
      NULL,
      false,
      'answer_published',
      '@' || NEW.author_username || ' answered your anonymous question! ✨',
      '"' || LEFT(NEW.answer_text, 140) || '"',
      'public-profile',
      NEW.author_username
    );
  END IF;

  IF NEW.is_public = true AND NEW.author_user_id IS NOT NULL THEN
    INSERT INTO public.notifications (
      recipient_user_id,
      actor_user_id,
      actor_name,
      actor_username,
      actor_avatar,
      is_anonymous,
      type,
      title,
      body,
      target_view,
      target_id,
      is_read
    )
    SELECT
      uf.follower_id,
      NEW.author_user_id,
      NEW.author_display_name,
      NEW.author_username,
      NULL,
      false,
      'answer_published',
      '@' || NEW.author_username || ' published a Q&A Story Card ✨',
      LEFT('"' || LEFT(NEW.answer_text, 120) || '"', 240),
      'public-profile',
      NEW.author_username,
      false
    FROM public.user_follows uf
    WHERE uf.following_id = NEW.author_user_id
      AND uf.follower_id IS DISTINCT FROM v_msg.sender_user_id
    LIMIT 2000;
  END IF;

  RETURN NULL;
END;
$$;

-- 5. Safe single-username login email lookup RPC (replaces bulk email column selection)
CREATE OR REPLACE FUNCTION public.resolve_login_email(p_username text)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_clean text;
  v_email text;
BEGIN
  v_clean := LOWER(TRIM(BOTH '@' FROM TRIM(COALESCE(p_username, ''))));
  IF v_clean = '' OR v_clean !~ '^[a-z0-9_.]{1,40}$' THEN
    RETURN NULL;
  END IF;

  SELECT email INTO v_email
  FROM public.profiles
  WHERE LOWER(username) = v_clean
  LIMIT 1;

  RETURN v_email;
END;
$$;

-- 6. Missing foreign-key & composite sorting indexes
CREATE INDEX IF NOT EXISTS idx_social_posts_pinned_created
  ON public.social_posts (is_pinned DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_community_rooms_created_desc
  ON public.community_rooms (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_message_answers_created_desc
  ON public.message_answers (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_anon_messages_sender_token_created
  ON public.anonymous_messages (sender_token, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_post_comments_parent_id_created
  ON public.post_comments (parent_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_room_messages_reply_to_id
  ON public.room_messages (reply_to_id);
CREATE INDEX IF NOT EXISTS idx_moderation_reports_resolved_by
  ON public.moderation_reports (resolved_by);
CREATE INDEX IF NOT EXISTS idx_campus_announcements_created_by
  ON public.campus_announcements (created_by);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_admin_user_id
  ON public.admin_audit_logs (admin_user_id);
CREATE INDEX IF NOT EXISTS idx_platform_settings_updated_by
  ON public.platform_settings (updated_by);
CREATE INDEX IF NOT EXISTS idx_post_likes_user_post
  ON public.post_likes (user_id, post_id);
CREATE INDEX IF NOT EXISTS idx_post_bookmarks_user_post
  ON public.post_bookmarks (user_id, post_id);
CREATE INDEX IF NOT EXISTS idx_poll_votes_post_option
  ON public.poll_votes (post_id, option_id, user_id);
