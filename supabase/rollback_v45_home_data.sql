-- Undo v45: remove the Home one-round-trip function. The app falls back to separate queries.
drop function if exists public.get_home_data(uuid[], date, date);
