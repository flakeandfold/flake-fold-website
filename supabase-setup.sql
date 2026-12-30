-- Run this entire file in Supabase → SQL Editor → New query.
create extension if not exists pgcrypto;

create table if not exists public.pickup_reservations (
  id uuid primary key default gen_random_uuid(),
  pickup_date date not null,
  pickup_time time not null,
  selections jsonb not null,
  status text not null default 'pending' check (status in ('pending','paid','released')),
  expires_at timestamptz not null,
  stripe_session_id text unique,
  customer_email text,
  email_sent_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists pickup_reservations_slot_idx
on public.pickup_reservations (pickup_date, pickup_time, status, expires_at);

alter table public.pickup_reservations enable row level security;
-- No public policies: only the server's service-role key may access this table.

create or replace function public.get_pickup_slot_availability(
  p_pickup_date date, p_max_per_slot integer
) returns table(pickup_time time, remaining integer)
language sql security definer set search_path = public as $$
  with slots as (
    select (time '13:00' + (n * interval '10 minutes'))::time as slot_time
    from generate_series(0,23) n
  ), counts as (
    select r.pickup_time, count(*)::integer as used
    from pickup_reservations r
    where r.pickup_date = p_pickup_date
      and (r.status = 'paid' or (r.status = 'pending' and r.expires_at > now()))
    group by r.pickup_time
  )
  select s.slot_time, greatest(0, p_max_per_slot - coalesce(c.used,0))
  from slots s left join counts c on c.pickup_time = s.slot_time
  order by s.slot_time;
$$;

create or replace function public.reserve_pickup_slot(
  p_pickup_date date, p_pickup_time time, p_selections jsonb,
  p_max_per_slot integer, p_hold_minutes integer
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  used_count integer;
  new_id uuid;
begin
  if p_pickup_date <> date '2027-02-13'
     or p_pickup_time < time '13:00' or p_pickup_time >= time '17:00'
     or extract(minute from p_pickup_time)::integer % 10 <> 0
     or jsonb_typeof(p_selections) <> 'array'
     or jsonb_array_length(p_selections) <> 4 then
    raise exception 'Invalid pickup request';
  end if;

  -- Serialize requests for the same date/time so two simultaneous checkouts
  -- cannot both claim the final available place.
  perform pg_advisory_xact_lock(hashtext(p_pickup_date::text || '|' || p_pickup_time::text));

  update pickup_reservations
    set status = 'released'
    where pickup_date = p_pickup_date and pickup_time = p_pickup_time
      and status = 'pending' and expires_at <= now();

  select count(*) into used_count
  from pickup_reservations
  where pickup_date = p_pickup_date and pickup_time = p_pickup_time
    and (status = 'paid' or (status = 'pending' and expires_at > now()));

  if used_count >= p_max_per_slot then
    return null;
  end if;

  insert into pickup_reservations(pickup_date,pickup_time,selections,status,expires_at)
  values(p_pickup_date,p_pickup_time,p_selections,'pending',now() + make_interval(mins => p_hold_minutes))
  returning id into new_id;

  return jsonb_build_object('reservation_id',new_id);
end;
$$;

create or replace function public.attach_checkout_session(
  p_reservation_id uuid, p_stripe_session_id text
) returns void language sql security definer set search_path = public as $$
  update pickup_reservations set stripe_session_id = p_stripe_session_id
  where id = p_reservation_id and status = 'pending';
$$;

create or replace function public.mark_reservation_paid(
  p_reservation_id uuid, p_stripe_session_id text, p_customer_email text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare r pickup_reservations%rowtype;
begin
  update pickup_reservations
    set status = 'paid',
        stripe_session_id = p_stripe_session_id,
        customer_email = p_customer_email
    where id = p_reservation_id and (stripe_session_id is null or stripe_session_id = p_stripe_session_id)
    returning * into r;
  if not found then
    select * into r from pickup_reservations where id = p_reservation_id and stripe_session_id = p_stripe_session_id;
  end if;
  if not found then return null; end if;
  return jsonb_build_object('reservation_id',r.id,'email',r.customer_email,
    'selections',r.selections,'pickup_time',r.pickup_time);
end;
$$;

create or replace function public.claim_confirmation_email(p_reservation_id uuid)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  update pickup_reservations set email_sent_at = now()
  where id = p_reservation_id and status = 'paid' and customer_email is not null and email_sent_at is null;
  return found;
end;
$$;

create or replace function public.release_reservation(p_reservation_id uuid)
returns void language sql security definer set search_path = public as $$
  update pickup_reservations set status = 'released'
  where id = p_reservation_id and status = 'pending';
$$;

create or replace function public.get_public_order_confirmation(p_stripe_session_id text)
returns jsonb language sql security definer set search_path = public as $$
  select jsonb_build_object('selections',selections,'pickup_date',pickup_date,'pickup_time',pickup_time)
  from pickup_reservations where stripe_session_id = p_stripe_session_id and status = 'paid';
$$;

revoke all on function public.get_pickup_slot_availability(date,integer) from public, anon, authenticated;
revoke all on function public.reserve_pickup_slot(date,time,jsonb,integer,integer) from public, anon, authenticated;
revoke all on function public.attach_checkout_session(uuid,text) from public, anon, authenticated;
revoke all on function public.mark_reservation_paid(uuid,text,text) from public, anon, authenticated;
revoke all on function public.claim_confirmation_email(uuid) from public, anon, authenticated;
revoke all on function public.release_reservation(uuid) from public, anon, authenticated;
revoke all on function public.get_public_order_confirmation(text) from public, anon, authenticated;
