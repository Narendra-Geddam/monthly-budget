-- v46: "anyone can add a bill paid by someone else".
-- add_expense / update_expense: when the payer is not the person saving, the payer gets a share row
-- (zero if they have no share) that is pending until they confirm; they are notified.
-- user_room_net: a bill counts only after its payer confirmed. No existing rows are affected
-- (checked: no live bill has payer <> creator or a non-accepted payer share).
-- Rollback: supabase/rollback_v46_payer_confirm.sql
CREATE OR REPLACE FUNCTION public.add_expense(p_room_id uuid, p_paid_by uuid, p_amount numeric, p_description text, p_category text, p_date date, p_splits jsonb, p_original_amount numeric DEFAULT NULL::numeric, p_original_currency text DEFAULT NULL::text, p_fx_rate numeric DEFAULT NULL::numeric, p_receipt_path text DEFAULT NULL::text, p_items jsonb DEFAULT NULL::jsonb, p_tax numeric DEFAULT 0, p_tip numeric DEFAULT 0)
 RETURNS room_expenses
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  uid uuid := auth.uid();
  rec public.room_expenses;
  split_sum numeric := 0;
  item jsonb;
  r public.rooms;
  splits jsonb := p_splits;
  amount numeric := p_amount;
  line jsonb;
  new_item_id uuid;
  mid uuid;
  ids uuid[];
begin
  if uid is null then raise exception 'Not authenticated' using errcode = '28000'; end if;
  if not public.is_room_member(p_room_id, uid) then
    raise exception 'You are not a member of this room' using errcode = '42501';
  end if;
  select * into r from public.rooms where id = p_room_id;
  if r.id is null then raise exception 'Room not found' using errcode = 'P0002'; end if;
  if not coalesce(r.members_can_add_expenses, true) and not public.is_room_admin(p_room_id, uid) then
    raise exception 'Only admins can add expenses in this room' using errcode = '42501';
  end if;
  if p_paid_by is null then
    raise exception 'Payer is required' using errcode = '22023';
  end if;
  if not public.is_room_member(p_room_id, p_paid_by) then
    raise exception 'Payer must be a room member' using errcode = '42501';
  end if;
  if p_description is null or char_length(trim(p_description)) < 1 then
    raise exception 'Description is required' using errcode = '22023';
  end if;
  if p_category is null or char_length(trim(p_category)) < 1 then
    raise exception 'Category is required' using errcode = '22023';
  end if;
  if p_date is null then
    raise exception 'Date is required' using errcode = '22023';
  end if;

  if p_items is not null then
    splits := public.splits_from_items(p_items, coalesce(p_tax, 0), coalesce(p_tip, 0));
    if amount is null or amount = 0 then
      amount := 0;
      for item in select value from jsonb_array_elements(splits) loop
        amount := amount + (item->>'share_amount')::numeric;
      end loop;
    end if;
  end if;

  if splits is null or jsonb_typeof(splits) <> 'array' or jsonb_array_length(splits) < 1 then
    raise exception 'At least one split is required' using errcode = '22023';
  end if;

  for item in select value from jsonb_array_elements(splits)
  loop
    if (item->>'user_id') is null then
      raise exception 'Each split needs a member' using errcode = '22023';
    end if;
    if not public.is_room_member(p_room_id, (item->>'user_id')::uuid) then
      raise exception 'All participants must be room members' using errcode = '42501';
    end if;
    if (item->>'share_amount')::numeric < 0 then
      raise exception 'Share amounts must be zero or more' using errcode = '22023';
    end if;
    split_sum := split_sum + (item->>'share_amount')::numeric;
  end loop;

  if abs(split_sum - amount) > 0.02 then
    raise exception 'Splits must add up to the expense amount' using errcode = '22023';
  end if;
  if amount is null or amount <= 0 then
    raise exception 'Amount must be greater than zero' using errcode = '22023';
  end if;

  insert into public.room_expenses (
    room_id, paid_by, created_by, amount, description, category, date,
    receipt_path, original_amount, original_currency, fx_rate, tax_amount, tip_amount
  ) values (
    p_room_id, p_paid_by, uid, amount, trim(p_description), p_category, p_date,
    nullif(p_receipt_path, ''), p_original_amount, nullif(p_original_currency, ''), p_fx_rate,
    coalesce(p_tax, 0), coalesce(p_tip, 0)
  ) returning * into rec;

  insert into public.expense_splits (expense_id, user_id, share_amount, status, responded_at)
  select
    rec.id,
    (split_item->>'user_id')::uuid,
    round((split_item->>'share_amount')::numeric, 2),
    case when (split_item->>'user_id')::uuid = uid then 'accepted' else 'pending' end,
    case when (split_item->>'user_id')::uuid = uid then now() else null end
  from jsonb_array_elements(splits) as split_item;

  if p_items is not null then
    for line in select value from jsonb_array_elements(p_items)
    loop
      insert into public.expense_items (expense_id, description, amount, sort_order)
      values (rec.id, coalesce(line->>'description', ''), coalesce((line->>'amount')::numeric, 0), coalesce((line->>'sort_order')::int, 0))
      returning id into new_item_id;
      ids := array(select jsonb_array_elements_text(coalesce(line->'member_ids', line->'members', '[]'::jsonb))::uuid);
      foreach mid in array ids loop
        insert into public.expense_item_shares (item_id, user_id) values (new_item_id, mid);
      end loop;
    end loop;
  end if;

  -- v46: someone else is the payer. They get a (possibly zero) share row that stays pending until
  -- they confirm they paid; the whole bill counts in balances only after that.
  if p_paid_by <> uid and not exists (select 1 from public.expense_splits where expense_id = rec.id and user_id = p_paid_by) then
    insert into public.expense_splits (expense_id, user_id, share_amount, status, responded_at)
    values (rec.id, p_paid_by, 0, 'pending', null);
  end if;
  if p_paid_by <> uid then
    perform public.notify_user(
      p_paid_by, p_room_id, 'share_request',
      public.profile_first_name(uid) || ' added ' || rec.description || ' ' || public.format_inr(rec.amount) || ' as paid by you',
      'Your share ' || public.format_inr(coalesce((select share_amount from public.expense_splits where expense_id = rec.id and user_id = p_paid_by), 0)) || '. Tap Confirm if you paid this.',
      'requests.html?eid=' || rec.id::text,
      uid, rec.id,
      jsonb_build_object('expense_id', rec.id, 'description', rec.description, 'amount', rec.amount,
        'share_amount', coalesce((select share_amount from public.expense_splits where expense_id = rec.id and user_id = p_paid_by), 0),
        'actor_id', uid, 'payer_confirm', true)
    );
  end if;

  for item in select value from jsonb_array_elements(splits)
  loop
    if (item->>'user_id')::uuid <> uid and (item->>'user_id')::uuid <> p_paid_by then
      perform public.notify_user(
        (item->>'user_id')::uuid, p_room_id, 'share_request',
        public.profile_first_name(uid) || ' added ' || rec.description || ' ' || public.format_inr(rec.amount) || ', your share ' || public.format_inr((item->>'share_amount')::numeric),
        'Tap Accept if this looks right.',
        'requests.html?eid=' || rec.id::text,
        uid, rec.id,
        jsonb_build_object('expense_id', rec.id, 'description', rec.description, 'amount', rec.amount, 'share_amount', (item->>'share_amount')::numeric, 'actor_id', uid)
      );
    end if;
  end loop;

  perform public.log_activity(p_room_id, uid, 'expense_added', 'expense', rec.id,
    jsonb_build_object(
      'description', rec.description,
      'amount', rec.amount,
      'category', rec.category,
      'paid_by', rec.paid_by,
      'shares', (select coalesce(jsonb_object_agg(s.user_id::text, s.share_amount), '{}'::jsonb)
                 from public.expense_splits s where s.expense_id = rec.id)
    ));
  return rec;
end;
$function$;

CREATE OR REPLACE FUNCTION public.update_expense(p_expense_id uuid, p_paid_by uuid, p_amount numeric, p_description text, p_category text, p_date date, p_splits jsonb)
 RETURNS room_expenses
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  uid uuid := auth.uid();
  rec public.room_expenses;
  split_sum numeric := 0;
  item jsonb;
  split_user uuid;
  new_amount numeric;
  new_status text;
  new_responded timestamptz;
  old_splits jsonb := '[]'::jsonb;
  prev_amount numeric;
  prev_status text;
  prev_responded timestamptz;
  before_amount numeric;
  before_description text;
  before_category text;
  before_paid_by uuid;
begin
  if uid is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;

  select * into rec from public.room_expenses where id = p_expense_id;
  before_amount := rec.amount;
  before_description := rec.description;
  before_category := rec.category;
  before_paid_by := rec.paid_by;
  if rec.id is null then
    raise exception 'Expense not found' using errcode = 'P0002';
  end if;
  if rec.created_by <> uid and not public.is_room_admin(rec.room_id, uid) then
    raise exception 'Only the person who added this expense or an admin can edit it' using errcode = '42501';
  end if;
  if not public.is_room_member(rec.room_id, p_paid_by) then
    raise exception 'Payer must be a room member' using errcode = '42501';
  end if;
  if p_splits is null or jsonb_typeof(p_splits) <> 'array' or jsonb_array_length(p_splits) < 1 then
    raise exception 'At least one split is required' using errcode = '22023';
  end if;

  for item in select value from jsonb_array_elements(p_splits)
  loop
    if not public.is_room_member(rec.room_id, (item->>'user_id')::uuid) then
      raise exception 'All participants must be room members' using errcode = '42501';
    end if;
    split_sum := split_sum + (item->>'share_amount')::numeric;
  end loop;
  if abs(split_sum - p_amount) > 0.009 then
    raise exception 'Splits must add up to the expense amount' using errcode = '22023';
  end if;

  update public.room_expenses
  set paid_by = p_paid_by,
      amount = p_amount,
      description = trim(p_description),
      category = p_category,
      date = p_date
  where id = p_expense_id
  returning * into rec;

  select coalesce(jsonb_agg(jsonb_build_object(
    'user_id', user_id, 'share_amount', share_amount, 'status', status, 'responded_at', responded_at
  )), '[]'::jsonb)
  into old_splits
  from public.expense_splits
  where expense_id = p_expense_id;

  delete from public.expense_splits where expense_id = p_expense_id;

  for item in select value from jsonb_array_elements(p_splits)
  loop
    split_user := (item->>'user_id')::uuid;
    new_amount := round((item->>'share_amount')::numeric, 2);
    if split_user = uid then
      new_status := 'accepted';
      new_responded := now();
    else
      select (x->>'share_amount')::numeric, x->>'status',
             nullif(x->>'responded_at','')::timestamptz
        into prev_amount, prev_status, prev_responded
      from jsonb_array_elements(old_splits) as x
      where (x->>'user_id')::uuid = split_user
      limit 1;
      if found and prev_status = 'accepted' and prev_amount = new_amount
         and not (split_user = p_paid_by and (before_paid_by is distinct from p_paid_by or before_amount is distinct from p_amount)) then
        new_status := 'accepted';
        new_responded := prev_responded;
      else
        new_status := 'pending';
        new_responded := null;
      end if;
    end if;

    insert into public.expense_splits (expense_id, user_id, share_amount, status, responded_at)
    values (rec.id, split_user, new_amount, new_status, new_responded);

    if split_user <> uid then
      perform public.notify_user(
        split_user, rec.room_id, 'expense_edited',
        public.profile_first_name(uid) || ' updated ' || rec.description,
        'An expense that includes you was changed.',
        'add-expense.html?id=' || rec.id::text,
        uid, rec.id,
        jsonb_build_object('expense_id', rec.id, 'description', rec.description, 'actor_id', uid)
      );
    end if;
  end loop;

  -- v46: a new payer other than the editor must confirm; give them a zero share row if they have none.
  if p_paid_by <> uid and before_paid_by is distinct from p_paid_by and not exists (select 1 from public.expense_splits where expense_id = rec.id and user_id = p_paid_by) then
    insert into public.expense_splits (expense_id, user_id, share_amount, status, responded_at)
    values (rec.id, p_paid_by, 0, 'pending', null);
    perform public.notify_user(
      p_paid_by, rec.room_id, 'share_request',
      public.profile_first_name(uid) || ' set ' || rec.description || ' ' || public.format_inr(rec.amount) || ' as paid by you',
      'Tap Confirm if you paid this.',
      'requests.html?eid=' || rec.id::text,
      uid, rec.id,
      jsonb_build_object('expense_id', rec.id, 'description', rec.description, 'amount', rec.amount, 'share_amount', 0, 'actor_id', uid, 'payer_confirm', true)
    );
  end if;

  perform public.log_activity(rec.room_id, uid, 'expense_edited', 'expense', rec.id,
    jsonb_build_object(
      'description', rec.description,
      'amount', rec.amount,
      'category', rec.category,
      'paid_by', rec.paid_by,
      'shares', (select coalesce(jsonb_object_agg(s.user_id::text, s.share_amount), '{}'::jsonb)
                 from public.expense_splits s where s.expense_id = rec.id),
      'before', jsonb_build_object(
        'amount', before_amount,
        'description', before_description,
        'category', before_category
      )
    ));
  return rec;
end;
$function$;

CREATE OR REPLACE FUNCTION public.user_room_net(p_room_id uuid, p_user_id uuid, p_start date, p_end date)
 RETURNS numeric
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  with accepted as (
    select s.user_id, s.share_amount, e.paid_by
    from public.expense_splits s
    join public.room_expenses e on e.id = s.expense_id
    where e.room_id = p_room_id and s.status = 'accepted'
      -- v46: a bill counts only once its payer has confirmed (payer share row, if any, is accepted).
      and not exists (select 1 from public.expense_splits ps
                      where ps.expense_id = e.id and ps.user_id = e.paid_by and ps.status <> 'accepted')
  ),
  confirmed as (
    select s.from_user, s.to_user, s.amount
    from public.settlements s
    where s.room_id = p_room_id
      and s.voided_at is null
      and lower(coalesce(s.status, '')) in ('confirmed', 'received', 'completed', '')
  )
  select coalesce((select sum(share_amount) from accepted where paid_by = p_user_id), 0)
       - coalesce((select sum(share_amount) from accepted where user_id = p_user_id), 0)
       + coalesce((select sum(amount) from confirmed where from_user = p_user_id), 0)
       - coalesce((select sum(amount) from confirmed where to_user = p_user_id), 0);
$function$;
