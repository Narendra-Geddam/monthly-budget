-- v45: one round trip for the Home screen.
-- Returns, for the rooms asked for, the same rows the app used to fetch with ~8 separate queries:
-- members (+ profile), every expense, every split, every settlement, plus the bills waiting for
-- the signed-in person and their personal transactions between p_start and p_end.
-- SECURITY INVOKER: row-level security applies exactly as for the old queries. Read-only, no tables changed.
create or replace function public.get_home_data(p_room_ids uuid[], p_start date, p_end date)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select jsonb_build_object(
    'rooms', coalesce((
      select jsonb_object_agg(r.rid::text, jsonb_build_object(
        'members', coalesce((
          select jsonb_agg(jsonb_build_object(
            'user_id', m.user_id, 'joined_at', m.joined_at, 'role', m.role,
            'display_name', p.display_name, 'avatar_url', p.avatar_url, 'phone', p.phone, 'upi_id', p.upi_id
          ) order by m.joined_at)
          from room_members m left join profiles p on p.id = m.user_id
          where m.room_id = r.rid), '[]'::jsonb),
        'expenses', coalesce((
          select jsonb_agg(to_jsonb(x) order by x.date desc)
          from (select id, room_id, paid_by, created_by, amount, description, category, date, created_at, receipt_path,
                       original_amount, original_currency, fx_rate, tax_amount, tip_amount
                from room_expenses where room_id = r.rid) x), '[]'::jsonb),
        'splits', coalesce((
          select jsonb_agg(to_jsonb(s))
          from (select es.expense_id, es.user_id, es.share_amount, es.status, es.responded_at, es.forced_by, es.forced_at
                from expense_splits es join room_expenses e on e.id = es.expense_id
                where e.room_id = r.rid) s), '[]'::jsonb),
        'settlements', coalesce((
          select jsonb_agg(to_jsonb(t) order by t.date desc)
          from (select id, room_id, from_user, to_user, amount, date, note, created_by, created_at, status, confirmed_at,
                       confirmed_by, rejected_at, rejected_by, voided_at, voided_by, proof_path
                from settlements where room_id = r.rid) t), '[]'::jsonb),
        'waiting', (
          select count(*) from expense_splits es join room_expenses e on e.id = es.expense_id
          where e.room_id = r.rid and es.user_id = auth.uid() and es.status = 'pending')
      ))
      from (select distinct unnest(p_room_ids) as rid) r), '{}'::jsonb),
    'personal', coalesce((
      select jsonb_agg(to_jsonb(q))
      from (select id, user_id, type, amount, category, date, note, created_at
            from transactions where user_id = auth.uid() and date >= p_start and date <= p_end) q), '[]'::jsonb)
  );
$$;
revoke all on function public.get_home_data(uuid[], date, date) from public, anon;
grant execute on function public.get_home_data(uuid[], date, date) to authenticated;
