-- =====================================================================
-- 004: Let the public (anon) key read the live map — and nothing else.
-- Run once in Supabase Dashboard → SQL Editor, after 001–003.
--
-- Newer Supabase projects no longer grant table privileges to the
-- anon/authenticated roles by default, so even with the RLS select
-- policy on `spots` the frontend got "permission denied for table spots".
-- `spots` holds no personal data (no plates), so read access is safe.
-- All other tables stay without grants AND with RLS on / no policies.
-- =====================================================================

grant usage on schema public to anon, authenticated;
grant select on table public.spots to anon, authenticated;

-- belt and braces: make sure the anon key can never write to the map
revoke insert, update, delete, truncate on table public.spots from anon, authenticated;
