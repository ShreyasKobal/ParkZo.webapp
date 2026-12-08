-- =============================================================================
-- ParkZo Phase 2, Step 5 — booking checkout and slot hold (database layer)
-- =============================================================================
--
-- WHY
--   Customers cannot book yet: the existing hold/booking functions are
--   service_role only, nothing converts a request into a hold plus a pending
--   booking atomically, expired holds can leave their pending booking blocking
--   a slot, and the rules for the locked requirements (1-hour minimum, full
--   operating-hours check, only 'available' slots assignable) are not enforced.
--   This migration adds the database layer the Next.js Route Handlers will call
--   (server-side only, one RPC per request = one transaction).
--
-- WHAT THIS DOES  (additive; nothing is dropped, renamed or deleted)
--
--   NEW FUNCTIONS (7) — all SECURITY DEFINER, pinned search_path, EXECUTE for
--   service_role ONLY (revoked from public / anon / authenticated):
--     booking_within_operating_hours(location, start, end)  STABLE  boolean
--     booking_request_problem(location, start, end, as_of)  STABLE  jsonb|null
--     quote_booking(location, vehicle, start, end)          STABLE  jsonb
--     expire_stale_checkouts(user, location, as_of)         volatile jsonb
--     create_checkout(user, location, vehicle, start, end,
--                     is_for_self, driver name, phone, plate) volatile jsonb
--     cancel_checkout(booking, user)                        volatile jsonb
--     get_checkout(booking, user)                           STABLE  jsonb
--
--   NEW INDEX (1):
--     slot_holds_one_active_per_user — UNIQUE (user_id) WHERE status='active'
--     One active checkout per user. (Also means the existing, unused
--     create_slot_hold can no longer create a second active hold per user.)
--
--   EXISTING FUNCTIONS CHANGED (2) — approved in the Step 5 plan:
--     slot_is_free           A PENDING booking stops blocking when it has a
--                            linked hold that is expired / released / active
--                            past expires_at. A pending booking with NO linked
--                            hold keeps blocking. Everything else is unchanged.
--     validate_booking_insert  A NEW pending/confirmed booking is rejected
--                            unless the slot status is 'available'
--                            (previously only 'disabled' / deleted were
--                            rejected). Everything else is unchanged.
--
--   EVERYTHING ELSE IS UNTOUCHED: assert_valid_booking_window, create_slot_hold,
--   get_slot_availability, lock_location_inventory, next_booking_code,
--   protect_booking_columns, release_expired_slot_holds, and the three public
--   RPCs (get_public_parking_overview, get_featured_parking,
--   get_public_parking_details) keep their exact definitions. No table, policy,
--   RLS setting, grant on an existing object, or parking_slots row is changed.
--   Legacy public.parking_bookings is not referenced.
--
-- DESIGN RULES
--   * Slots: only status='available', not soft-deleted slots are ever assigned.
--     held / occupied / disabled are never assigned. Nothing here writes
--     parking_slots (admin-controlled statuses are preserved).
--   * Expiry: holds live 5 minutes. Expiry cleanup runs ONLY inside write
--     transactions (create_checkout, cancel_checkout, expire_stale_checkouts).
--     get_checkout / quote_booking / the rules helpers are genuinely read-only.
--     Decisions inside write operations use clock_timestamp() read AFTER the
--     locks are acquired.
--   * Lock order, everywhere: (1) per-user advisory lock, (2) per-location
--     advisory lock. No function ever takes a second location's lock or goes
--     back for a user lock. Row locks are taken holds-first then bookings,
--     each in ascending id order, so overlapping cleanups cannot form a cycle.
--     lock_timeout = 5s inside the write functions (55P03 / 40P01 are
--     retryable; checkout is idempotent).
--   * Checkout creates: active hold + PENDING booking (linked through
--     slot_holds.booking_id) + primary driver row, atomically. The hold is NOT
--     converted here; conversion and confirmation belong to Step 6 (payments).
--   * Operating hours use the fixed MVP timezone Asia/Kolkata; a day with no
--     parking_hours row, or a closed day, offers no booking window; overnight
--     windows (close <= open) run into the next day; touching windows merge.
--   * Prices come from the location row only: blocks = ceil(seconds/1800),
--     amount = round(blocks * rate / 2, 2) — the existing booking rules.
--
-- SAFETY / ROLLBACK
--   Wrapped in one transaction with a pre-flight. To roll back after applying:
--   drop the 7 new functions and the index, and restore the two changed
--   functions from migration 20260928120000_phase2_core_schema.sql (their
--   original definitions). No data is touched by this migration.
--
-- NOT APPLIED to shared Supabase by this file's author. Review first.
-- =============================================================================

begin;

-- Pre-flight: fail loudly (and roll back) if the required objects are missing
-- or the unique index could not be built.
do $$
begin
  if to_regclass('public.bookings') is null
     or to_regclass('public.slot_holds') is null
     or to_regclass('public.booking_drivers') is null
     or to_regclass('public.parking_slots') is null
     or to_regclass('public.parking_locations') is null
     or to_regclass('public.parking_hours') is null then
    raise exception 'Pre-flight failed: Phase 2 tables not found. Apply 20260928120000_phase2_core_schema.sql first.';
  end if;
  if to_regprocedure('public.slot_is_free(uuid, timestamptz, timestamptz, uuid)') is null
     or to_regprocedure('public.validate_booking_insert()') is null
     or to_regprocedure('public.lock_location_inventory(uuid)') is null then
    raise exception 'Pre-flight failed: required Phase 2 functions not found.';
  end if;
  if exists (select 1 from public.slot_holds where status = 'active'
             group by user_id having count(*) > 1) then
    raise exception 'Pre-flight failed: a user already has more than one active hold; resolve it before adding the one-active-hold-per-user index.';
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- 1. CHANGED: slot_is_free
--    Same signature, language, security and search_path as before. The only
--    difference: a PENDING booking does not block when its linked hold is dead.
-- -----------------------------------------------------------------------------
create or replace function public.slot_is_free(
  p_slot_id        uuid,
  p_start_time     timestamptz,
  p_end_time       timestamptz,
  p_ignore_user_id uuid default null
)
returns boolean
language sql
security definer
set search_path = public
as $$
  select
    not exists (
      select 1 from public.bookings b
      where b.slot_id = p_slot_id
        and b.status in ('pending', 'confirmed')
        and tstzrange(b.start_time, b.end_time, '[)') && tstzrange(p_start_time, p_end_time, '[)')
        -- Step 5: a pending booking whose linked checkout hold is dead no longer
        -- blocks. A pending booking with no linked hold keeps blocking.
        and not (
          b.status = 'pending'
          and exists (
            select 1 from public.slot_holds lh
            where lh.booking_id = b.id
              and (lh.status in ('expired', 'released')
                   or (lh.status = 'active' and lh.expires_at <= now()))
          )
        )
    )
    and not exists (
      select 1 from public.slot_holds h
      where h.slot_id = p_slot_id
        and h.status = 'active'
        and h.expires_at > now()
        and (p_ignore_user_id is null or h.user_id <> p_ignore_user_id)
        and tstzrange(h.start_time, h.end_time, '[)') && tstzrange(p_start_time, p_end_time, '[)')
    )
$$;

-- -----------------------------------------------------------------------------
-- 2. CHANGED: validate_booking_insert
--    Identical to the original except for the marked block: a NEW pending or
--    confirmed booking now requires parking_slots.status = 'available'.
-- -----------------------------------------------------------------------------
create or replace function public.validate_booking_insert()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  loc  public.parking_locations%rowtype;
  slot public.parking_slots%rowtype;
  v_rate numeric(10,2);
begin
  perform public.lock_location_inventory(new.location_id);
  loc := public.assert_valid_booking_window(new.location_id, new.start_time, new.end_time);

  select * into slot from public.parking_slots where id = new.slot_id;
  if not found or slot.deleted_at is not null or slot.status = 'disabled' then
    raise exception 'Slot no longer available';
  end if;
  -- Step 5: a NEW live booking may only use a slot that is 'available'
  -- (held / occupied are admin-controlled states and must never be booked).
  if new.status in ('pending', 'confirmed') and slot.status <> 'available' then
    raise exception 'Slot no longer available';
  end if;
  if new.status in ('pending', 'confirmed')
     and not public.slot_is_free(new.slot_id, new.start_time, new.end_time, new.booked_by) then
    raise exception 'Slot no longer available';
  end if;

  v_rate := case new.vehicle_type when '2_wheeler' then loc.rate_2w_per_hour else loc.rate_4w_per_hour end;
  if new.rate_per_hour <> v_rate then
    raise exception 'Rate % does not match the location rate %', new.rate_per_hour, v_rate;
  end if;
  if new.amount <> round(new.billable_blocks * new.rate_per_hour / 2, 2) then
    raise exception 'Amount % does not match % blocks at % per hour',
      new.amount, new.billable_blocks, new.rate_per_hour;
  end if;
  return new;
end $$;

-- -----------------------------------------------------------------------------
-- 3. Unique index: one active checkout (active hold) per user.
-- -----------------------------------------------------------------------------
create unique index if not exists slot_holds_one_active_per_user
  on public.slot_holds (user_id)
  where status = 'active';

-- -----------------------------------------------------------------------------
-- 4. booking_within_operating_hours — is the WHOLE window inside opening hours?
--    STABLE, read-only. Timezone: Asia/Kolkata (fixed MVP timezone).
-- -----------------------------------------------------------------------------
create or replace function public.booking_within_operating_hours(
  p_location_id uuid,
  p_start_time  timestamptz,
  p_end_time    timestamptz
)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_is_24_7     boolean;
  v_local_start timestamp;
  v_local_end   timestamp;
  v_cursor      timestamp;
  r             record;
begin
  if p_location_id is null or p_start_time is null or p_end_time is null
     or p_end_time <= p_start_time then
    return false;
  end if;

  select l.is_24_7 into v_is_24_7
  from public.parking_locations l
  where l.id = p_location_id;
  if not found then
    return false;
  end if;
  if v_is_24_7 then
    return true;
  end if;

  v_local_start := p_start_time at time zone 'Asia/Kolkata';
  v_local_end   := p_end_time   at time zone 'Asia/Kolkata';
  v_cursor      := v_local_start;

  -- Open intervals for every local day from the day before the start (an
  -- overnight window can reach into the start day) to the day of the end.
  -- A closed day or a day with no row contributes nothing.
  for r in
    select w.open_at, w.close_at
    from (
      select d.day::date + h.open_time as open_at,
             d.day::date + h.close_time
               + case when h.close_time <= h.open_time then interval '1 day'
                      else interval '0' end as close_at
      from generate_series(
             (v_local_start::date - 1)::timestamp,
             v_local_end::date::timestamp,
             interval '1 day') as d(day)
      join public.parking_hours h
        on h.location_id = p_location_id
       and h.day_of_week = extract(dow from d.day)::smallint
       and not h.is_closed
    ) w
    order by w.open_at
  loop
    exit when v_cursor >= v_local_end;
    if r.open_at > v_cursor then
      return false;            -- a gap before the window is fully covered
    end if;
    if r.close_at > v_cursor then
      v_cursor := r.close_at;  -- covered further (touching windows merge)
    end if;
  end loop;

  return v_cursor >= v_local_end;
end $$;

-- -----------------------------------------------------------------------------
-- 5. booking_request_problem — the single source of booking-request rules.
--    Returns NULL when the request is acceptable, else {code, message}.
--    STABLE, read-only. Used by quote_booking and create_checkout so they can
--    never disagree.
--    Two clock references, deliberately different:
--    * p_as_of (optional) is used ONLY for the 5-minute past-time allowance.
--      NULL = now() (the quote path, which holds no locks). create_checkout
--      passes the clock_timestamp() it read AFTER taking its locks, so a request
--      that waited for a lock is judged at the moment it is actually processed.
--    * The future-booking limit is ALWAYS measured from now() (transaction
--      start), exactly like the existing assert_valid_booking_window trigger,
--      so the helper and the trigger can never disagree about it. p_as_of does
--      not affect it.
-- -----------------------------------------------------------------------------
create or replace function public.booking_request_problem(
  p_location_id uuid,
  p_start_time  timestamptz,
  p_end_time    timestamptz,
  p_as_of       timestamptz default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  loc       public.parking_locations%rowtype;
  v_minutes numeric;
  v_as_of   timestamptz := coalesce(p_as_of, now());
begin
  if p_start_time is null or p_end_time is null or p_end_time <= p_start_time then
    return jsonb_build_object('code', 'invalid_window',
      'message', 'Booking end time must be after its start time');
  end if;

  select * into loc from public.parking_locations where id = p_location_id;
  if p_location_id is null or not found or loc.deleted_at is not null or loc.status <> 'approved' then
    return jsonb_build_object('code', 'location_unavailable',
      'message', 'This parking location is not open for booking');
  end if;

  v_minutes := extract(epoch from (p_end_time - p_start_time)) / 60;

  if v_minutes < 60 then
    return jsonb_build_object('code', 'min_duration',
      'message', 'Bookings must be at least 1 hour long');
  end if;
  if v_minutes > loc.max_booking_duration_minutes then
    return jsonb_build_object('code', 'max_duration',
      'message', format('Booking exceeds the maximum duration of %s minutes for this location',
                        loc.max_booking_duration_minutes));
  end if;
  if p_start_time > now() + make_interval(days => loc.future_booking_limit_days) then
    return jsonb_build_object('code', 'too_far_ahead',
      'message', format('Bookings can be made at most %s days ahead for this location',
                        loc.future_booking_limit_days));
  end if;
  if p_start_time < v_as_of - interval '5 minutes' then
    return jsonb_build_object('code', 'in_past',
      'message', 'Booking start time is in the past');
  end if;
  if not public.booking_within_operating_hours(p_location_id, p_start_time, p_end_time) then
    return jsonb_build_object('code', 'outside_hours',
      'message', 'The requested time is outside this location''s operating hours');
  end if;

  return null;
end $$;

-- -----------------------------------------------------------------------------
-- 6. quote_booking — validate + price + availability for a window. READ-ONLY.
--    Not a reservation; returns no slot ids.
--    Result:  { valid:false, code, message }                       (rule broken)
--             { valid:true, available:true|false, available_slots, code,
--               message, duration_minutes, billable_blocks,
--               rate_per_hour, amount, currency, location_name }
-- -----------------------------------------------------------------------------
create or replace function public.quote_booking(
  p_location_id  uuid,
  p_vehicle_type text,
  p_start_time   timestamptz,
  p_end_time     timestamptz
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_problem jsonb;
  loc       public.parking_locations%rowtype;
  v_blocks  integer;
  v_rate    numeric(10,2);
  v_avail   integer;
begin
  if p_vehicle_type is null or p_vehicle_type not in ('2_wheeler', '4_wheeler') then
    return jsonb_build_object('valid', false, 'code', 'invalid_vehicle_type',
      'message', 'Vehicle type must be 2_wheeler or 4_wheeler');
  end if;

  v_problem := public.booking_request_problem(p_location_id, p_start_time, p_end_time);
  if v_problem is not null then
    return jsonb_build_object('valid', false) || v_problem;
  end if;

  select * into loc from public.parking_locations where id = p_location_id;
  v_rate   := case p_vehicle_type when '2_wheeler' then loc.rate_2w_per_hour else loc.rate_4w_per_hour end;
  v_blocks := ceil(extract(epoch from (p_end_time - p_start_time)) / 1800.0)::integer;

  select count(*)::integer into v_avail
  from public.parking_slots s
  where s.location_id = p_location_id
    and s.deleted_at is null
    and s.status = 'available'
    and public.slot_is_free(s.id, p_start_time, p_end_time, null);

  return jsonb_build_object(
    'valid',            true,
    'available',        v_avail > 0,
    'available_slots',  v_avail,
    'code',             case when v_avail > 0 then null else 'no_slots_available' end,
    'message',          case when v_avail > 0 then null
                             else 'No slots available for the selected time' end,
    'duration_minutes', round(extract(epoch from (p_end_time - p_start_time)) / 60, 2),
    'billable_blocks',  v_blocks,
    'rate_per_hour',    v_rate,
    'amount',           round(v_blocks * v_rate / 2, 2),
    'currency',         'INR',
    'location_name',    loc.name
  );
end $$;

-- -----------------------------------------------------------------------------
-- 7. expire_stale_checkouts — physical cleanup, WRITE operations only.
--    Scope: this user's stale holds at ALL locations, plus every user's stale
--    holds at p_location_id. Then every PENDING booking (that user's, or at that
--    location) whose linked hold is 'expired' or 'released' (including holds
--    marked earlier). Pending bookings with NO linked hold are never touched.
--    Never modifies parking_slots.
--    Locks: user advisory lock, then location advisory lock (re-entrant when the
--    caller already holds them). Row locks: holds then bookings, ascending id.
--    p_as_of lets a caller pass the single clock reading it already took.
-- -----------------------------------------------------------------------------
create or replace function public.expire_stale_checkouts(
  p_user_id     uuid,
  p_location_id uuid default null,
  p_as_of       timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_now      timestamptz;
  v_holds    integer := 0;
  v_bookings integer := 0;
begin
  if p_user_id is null then
    raise exception 'p_user_id is required';
  end if;

  perform set_config('lock_timeout', '5s', true);
  perform pg_advisory_xact_lock(hashtextextended('parkzo:checkout:user:' || p_user_id::text, 0));
  if p_location_id is not null then
    perform public.lock_location_inventory(p_location_id);
  end if;
  v_now := coalesce(p_as_of, clock_timestamp());

  -- A. stale active holds (this user anywhere; anyone at this location)
  with c as (
    select h.id
    from public.slot_holds h
    where h.status = 'active'
      and h.expires_at <= v_now
      and (h.user_id = p_user_id or h.location_id = p_location_id)
    order by h.id
    for update
  ), u as (
    update public.slot_holds h
       set status = 'expired'
      from c
     where h.id = c.id
    returning h.id
  )
  select count(*)::integer into v_holds from u;

  -- B. pending bookings whose linked hold is expired or released
  with c as (
    select b.id
    from public.bookings b
    where b.status = 'pending'
      and (b.booked_by = p_user_id or b.location_id = p_location_id)
      and exists (
        select 1 from public.slot_holds h
        where h.booking_id = b.id and h.status in ('expired', 'released')
      )
    order by b.id
    for update of b
  ), u as (
    update public.bookings b
       set status = 'expired', expired_at = v_now
      from c
     where b.id = c.id
    returning b.id
  )
  select count(*)::integer into v_bookings from u;

  return jsonb_build_object('expired_holds', v_holds, 'expired_bookings', v_bookings);
end $$;

-- -----------------------------------------------------------------------------
-- 8. create_checkout — atomic: hold + PENDING booking + primary driver row.
--    Business outcomes are RETURNED as {ok:false, code, message}; only truly
--    unexpected conditions raise (23P01 = lost the slot race, 23505 = index
--    backstop, 23514 = driver-detail constraint, 55P03 / 40P01 = lock problems).
--    Reuse: an identical live checkout of this user returns the same booking
--    (reused:true). A different one returns checkout_in_progress and cancels
--    nothing. The hold stays 'active' (conversion is Step 6).
-- -----------------------------------------------------------------------------
create or replace function public.create_checkout(
  p_user_id        uuid,
  p_location_id    uuid,
  p_vehicle_type   text,
  p_start_time     timestamptz,
  p_end_time       timestamptz,
  p_is_for_self    boolean,
  p_driver_name    text,
  p_driver_phone   text,
  p_vehicle_number text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_now        timestamptz;
  v_problem    jsonb;
  v_name       text := nullif(btrim(p_driver_name), '');
  v_phone      text := nullif(btrim(p_driver_phone), '');
  v_plate      text := nullif(upper(regexp_replace(btrim(p_vehicle_number), '\s+', ' ', 'g')), '');
  loc          public.parking_locations%rowtype;
  v_live       record;
  v_slot_id    uuid;
  v_blocks     integer;
  v_rate       numeric(10,2);
  v_amount     numeric(10,2);
  v_hold       public.slot_holds;
  v_booking    public.bookings;
  v_booking_id uuid;
  v_reused     boolean := false;
begin
  if p_user_id is null then
    raise exception 'p_user_id is required';
  end if;
  if p_location_id is null then
    return jsonb_build_object('ok', false, 'code', 'location_unavailable',
      'message', 'This parking location is not open for booking');
  end if;
  if p_vehicle_type is null or p_vehicle_type not in ('2_wheeler', '4_wheeler') then
    return jsonb_build_object('ok', false, 'code', 'invalid_vehicle_type',
      'message', 'Vehicle type must be 2_wheeler or 4_wheeler');
  end if;
  if p_is_for_self is null or v_name is null or v_phone is null or v_plate is null then
    return jsonb_build_object('ok', false, 'code', 'invalid_request',
      'message', 'Driver name, phone, vehicle number and booking type are required');
  end if;
  -- Same format the table enforces (booking_drivers_phone_format, unchanged):
  -- optional leading +, then 7 to 15 digits, no spaces or other characters.
  if v_phone !~ '^\+?[0-9]{7,15}$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_request', 'field', 'driver_phone',
      'message', 'Driver phone must be 7 to 15 digits with an optional leading +, and no spaces');
  end if;

  -- Lock order: user, then location. Then ONE clock reading for every decision.
  perform set_config('lock_timeout', '5s', true);
  perform pg_advisory_xact_lock(hashtextextended('parkzo:checkout:user:' || p_user_id::text, 0));
  perform public.lock_location_inventory(p_location_id);
  v_now := clock_timestamp();

  perform public.expire_stale_checkouts(p_user_id, p_location_id, v_now);

  -- One active checkout per user: reuse an identical one, refuse a different one.
  select h.id as hold_id, h.expires_at, b.id as booking_id, b.location_id,
         b.vehicle_type, b.start_time, b.end_time, b.is_for_self,
         d.driver_name, d.driver_phone, d.vehicle_number
    into v_live
  from public.slot_holds h
  left join public.bookings b on b.id = h.booking_id
  left join public.booking_drivers d on d.booking_id = b.id and d.is_primary
  where h.user_id = p_user_id
    and h.status = 'active'
    and h.expires_at > v_now
  limit 1;

  if found then
    if v_live.booking_id is not null
       and v_live.location_id  = p_location_id
       and v_live.vehicle_type = p_vehicle_type
       and v_live.start_time   = p_start_time
       and v_live.end_time     = p_end_time
       and v_live.is_for_self  = p_is_for_self
       and v_live.driver_name  = v_name
       and v_live.driver_phone = v_phone
       and v_live.vehicle_number = v_plate then
      v_booking_id := v_live.booking_id;
      v_reused := true;
    else
      return jsonb_build_object('ok', false, 'code', 'checkout_in_progress',
        'message', 'You already have a checkout in progress',
        'booking_id', v_live.booking_id,
        'hold_expires_at', v_live.expires_at);
    end if;
  end if;

  if not v_reused then
    v_problem := public.booking_request_problem(p_location_id, p_start_time, p_end_time, v_now);
    if v_problem is not null then
      return jsonb_build_object('ok', false) || v_problem;
    end if;

    select * into loc from public.parking_locations where id = p_location_id;

    -- First assignable slot by number: only 'available', not deleted, free for
    -- the whole window. Never held / occupied / disabled.
    select s.id into v_slot_id
    from public.parking_slots s
    where s.location_id = p_location_id
      and s.deleted_at is null
      and s.status = 'available'
      and public.slot_is_free(s.id, p_start_time, p_end_time, null)
    order by substring(s.slot_number from '^[A-Z]+'),
             substring(s.slot_number from '[0-9]+$')::integer
    limit 1;
    if v_slot_id is null then
      return jsonb_build_object('ok', false, 'code', 'no_slots_available',
        'message', 'No slots available for the selected time');
    end if;

    v_rate   := case p_vehicle_type when '2_wheeler' then loc.rate_2w_per_hour else loc.rate_4w_per_hour end;
    v_blocks := ceil(extract(epoch from (p_end_time - p_start_time)) / 1800.0)::integer;
    v_amount := round(v_blocks * v_rate / 2, 2);

    insert into public.slot_holds (slot_id, location_id, user_id, start_time, end_time, status, expires_at)
    values (v_slot_id, p_location_id, p_user_id, p_start_time, p_end_time, 'active',
            v_now + interval '5 minutes')
    returning * into v_hold;

    insert into public.bookings (booked_by, location_id, slot_id, vehicle_type, start_time, end_time,
                                 is_for_self, billable_blocks, rate_per_hour, amount, status)
    values (p_user_id, p_location_id, v_slot_id, p_vehicle_type, p_start_time, p_end_time,
            p_is_for_self, v_blocks, v_rate, v_amount, 'pending')
    returning * into v_booking;

    -- Link the hold to its pending booking; the hold stays 'active'.
    update public.slot_holds set booking_id = v_booking.id where id = v_hold.id;

    insert into public.booking_drivers (booking_id, driver_name, driver_phone, vehicle_number, is_primary)
    values (v_booking.id, v_name, v_phone, v_plate, true);

    v_booking_id := v_booking.id;
  end if;

  return (
    select jsonb_build_object(
      'ok', true,
      'reused', v_reused,
      'server_now', clock_timestamp(),
      'booking', jsonb_build_object(
        'id', b.id, 'code', b.booking_code, 'status', b.status,
        'location_id', b.location_id, 'location_name', l.name,
        'slot_number', s.slot_number, 'vehicle_type', b.vehicle_type,
        'start_time', b.start_time, 'end_time', b.end_time,
        'is_for_self', b.is_for_self, 'billable_blocks', b.billable_blocks,
        'rate_per_hour', b.rate_per_hour, 'amount', b.amount, 'currency', b.currency),
      'hold', jsonb_build_object('id', h.id, 'expires_at', h.expires_at)
    )
    from public.bookings b
    join public.slot_holds h on h.booking_id = b.id
    join public.parking_slots s on s.id = b.slot_id
    join public.parking_locations l on l.id = b.location_id
    where b.id = v_booking_id
  );
end $$;

-- -----------------------------------------------------------------------------
-- 9. cancel_checkout — the customer abandons a checkout.
--    Outcome 'cancelled'        a still-live pending checkout (hold released)
--            'already_cancelled' repeat call
--            'expired'          the hold had already expired (never 'cancelled')
--    confirmed / completed bookings -> not_cancellable. Wrong owner or unknown
--    id -> not_found. Idempotent.
-- -----------------------------------------------------------------------------
create or replace function public.cancel_checkout(
  p_booking_id uuid,
  p_user_id    uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_loc   uuid;
  v_owner uuid;
  v_now   timestamptz;
  b       public.bookings;
  h       public.slot_holds;
begin
  if p_booking_id is null or p_user_id is null then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'Booking not found');
  end if;

  -- Unlocked read only to learn the location and verify the owner.
  select location_id, booked_by into v_loc, v_owner
  from public.bookings where id = p_booking_id;
  if not found or v_owner <> p_user_id then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'Booking not found');
  end if;

  -- Lock order: user, then location. One clock reading after the locks.
  perform set_config('lock_timeout', '5s', true);
  perform pg_advisory_xact_lock(hashtextextended('parkzo:checkout:user:' || p_user_id::text, 0));
  perform public.lock_location_inventory(v_loc);
  v_now := clock_timestamp();

  -- Expire anything stale first: a hold past its time makes its pending booking
  -- 'expired' here, so it can never be cancelled afterwards.
  perform public.expire_stale_checkouts(p_user_id, v_loc, v_now);

  -- Re-read under the locks (holds first, then bookings: the cleanup's order).
  select * into h from public.slot_holds where booking_id = p_booking_id for update;
  select * into b from public.bookings where id = p_booking_id for update;

  if b.status = 'cancelled' then
    return jsonb_build_object('ok', true, 'outcome', 'already_cancelled',
      'booking', jsonb_build_object('id', b.id, 'code', b.booking_code, 'status', b.status));
  elsif b.status = 'expired' then
    return jsonb_build_object('ok', true, 'outcome', 'expired',
      'booking', jsonb_build_object('id', b.id, 'code', b.booking_code, 'status', b.status));
  elsif b.status <> 'pending' then
    return jsonb_build_object('ok', false, 'code', 'not_cancellable',
      'message', 'This booking can no longer be cancelled here', 'status', b.status);
  end if;

  -- Still-live pending checkout: release the hold and cancel the booking.
  if h.id is not null and h.status = 'active' then
    update public.slot_holds set status = 'released' where id = h.id;
  end if;
  update public.bookings
     set status = 'cancelled', cancelled_at = v_now, cancelled_by = p_user_id,
         cancellation_reason = 'checkout_cancelled'
   where id = b.id;

  return jsonb_build_object('ok', true, 'outcome', 'cancelled',
    'booking', jsonb_build_object('id', b.id, 'code', b.booking_code, 'status', 'cancelled'));
end $$;

-- -----------------------------------------------------------------------------
-- 10. get_checkout — read-only checkout state for the booking's owner.
--     STABLE, writes nothing. A pending booking whose linked hold is no longer
--     live is REPORTED as 'expired' (derived) even before the rows are updated.
-- -----------------------------------------------------------------------------
create or replace function public.get_checkout(
  p_booking_id uuid,
  p_user_id    uuid
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  b           public.bookings;
  h           public.slot_holds;
  d           public.booking_drivers;
  v_effective text;
  v_remaining integer;
begin
  select * into b from public.bookings where id = p_booking_id and booked_by = p_user_id;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'Booking not found');
  end if;

  select * into h from public.slot_holds where booking_id = b.id;
  select * into d from public.booking_drivers where booking_id = b.id and is_primary;

  v_effective := b.status;
  if b.status = 'pending' and h.id is not null
     and (h.status in ('expired', 'released')
          or (h.status = 'active' and h.expires_at <= now())) then
    v_effective := 'expired';
  end if;

  v_remaining := case
    when v_effective = 'pending' and h.id is not null and h.status = 'active'
      then greatest(0, floor(extract(epoch from (h.expires_at - now()))))::integer
    else null end;

  return jsonb_build_object(
    'ok', true,
    'server_now', now(),
    'effective_status', v_effective,
    'seconds_remaining', v_remaining,
    'booking', jsonb_build_object(
      'id', b.id, 'code', b.booking_code, 'status', b.status,
      'location_id', b.location_id,
      'location_name', (select l.name from public.parking_locations l where l.id = b.location_id),
      'slot_number', (select s.slot_number from public.parking_slots s where s.id = b.slot_id),
      'vehicle_type', b.vehicle_type, 'start_time', b.start_time, 'end_time', b.end_time,
      'is_for_self', b.is_for_self, 'billable_blocks', b.billable_blocks,
      'rate_per_hour', b.rate_per_hour, 'amount', b.amount, 'currency', b.currency),
    'hold', case when h.id is null then null
                 else jsonb_build_object('id', h.id, 'status', h.status, 'expires_at', h.expires_at) end,
    'driver', case when d.id is null then null
                   else jsonb_build_object('name', d.driver_name, 'phone', d.driver_phone,
                                           'vehicle_number', d.vehicle_number) end
  );
end $$;

-- -----------------------------------------------------------------------------
-- 11. Comments and privileges.
--     Supabase grants EXECUTE on new functions to anon/authenticated by default:
--     reset, then grant to service_role ONLY. (Browsers can never call these;
--     only the server, with its privileged key, can.)
-- -----------------------------------------------------------------------------
comment on function public.booking_within_operating_hours(uuid, timestamptz, timestamptz) is
  'Read-only. True when the whole window lies inside the location''s operating hours (24/7, custom hours, overnight and touching windows; fixed timezone Asia/Kolkata; missing/closed day = no window). Migration 20261116120000.';
comment on function public.booking_request_problem(uuid, timestamptz, timestamptz, timestamptz) is
  'Read-only. NULL when a booking request is acceptable, else {code,message}: invalid_window, location_unavailable, min_duration (1h), max_duration, too_far_ahead, in_past, outside_hours. p_as_of (default now()) is the instant the 5-minute past allowance is measured from (create_checkout passes its post-lock clock_timestamp()); the future limit is always measured from transaction-start now(), like the assert_valid_booking_window trigger. Shared by quote_booking and create_checkout. Migration 20261116120000.';
comment on function public.quote_booking(uuid, text, timestamptz, timestamptz) is
  'Read-only quote: rules + server-calculated price (30-minute blocks) + availability count. Not a reservation. Server-only. Migration 20261116120000.';
comment on function public.expire_stale_checkouts(uuid, uuid, timestamptz) is
  'WRITE-path cleanup only. Expires stale active holds (this user anywhere, anyone at the location) and linked pending bookings of expired/released holds. Never touches parking_slots. Lock order: user then location. Migration 20261116120000.';
comment on function public.create_checkout(uuid, uuid, text, timestamptz, timestamptz, boolean, text, text, text) is
  'Atomic checkout: first available slot by number, 5-minute active hold + pending booking + primary driver. Idempotent for identical requests; one active checkout per user. Server-only. Migration 20261116120000.';
comment on function public.cancel_checkout(uuid, uuid) is
  'Cancels a still-live pending checkout; an already-expired one ends as expired, never cancelled. Idempotent. Server-only. Migration 20261116120000.';
comment on function public.get_checkout(uuid, uuid) is
  'Read-only checkout state for the booking owner, with a derived effective_status. Server-only. Migration 20261116120000.';

revoke all on function public.booking_within_operating_hours(uuid, timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.booking_request_problem(uuid, timestamptz, timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.quote_booking(uuid, text, timestamptz, timestamptz)            from public, anon, authenticated;
revoke all on function public.expire_stale_checkouts(uuid, uuid, timestamptz)                from public, anon, authenticated;
revoke all on function public.create_checkout(uuid, uuid, text, timestamptz, timestamptz, boolean, text, text, text) from public, anon, authenticated;
revoke all on function public.cancel_checkout(uuid, uuid)                                    from public, anon, authenticated;
revoke all on function public.get_checkout(uuid, uuid)                                       from public, anon, authenticated;

grant execute on function public.booking_within_operating_hours(uuid, timestamptz, timestamptz) to service_role;
grant execute on function public.booking_request_problem(uuid, timestamptz, timestamptz, timestamptz) to service_role;
grant execute on function public.quote_booking(uuid, text, timestamptz, timestamptz)            to service_role;
grant execute on function public.expire_stale_checkouts(uuid, uuid, timestamptz)                to service_role;
grant execute on function public.create_checkout(uuid, uuid, text, timestamptz, timestamptz, boolean, text, text, text) to service_role;
grant execute on function public.cancel_checkout(uuid, uuid)                                    to service_role;
grant execute on function public.get_checkout(uuid, uuid)                                       to service_role;

-- slot_is_free keeps its original privileges (service_role only); restate them
-- so the result is explicit. validate_booking_insert is a trigger function whose
-- privileges are intentionally left exactly as they were.
revoke all on function public.slot_is_free(uuid, timestamptz, timestamptz, uuid) from public, anon, authenticated;
grant execute on function public.slot_is_free(uuid, timestamptz, timestamptz, uuid) to service_role;

commit;

-- =============================================================================
-- READ-ONLY VERIFICATION QUERIES (run manually AFTER the migration has been
-- approved and applied; none of these change anything).
-- =============================================================================
--
-- A. Per-function fingerprints. Compare with the recorded live baselines
--    (use the SAME fingerprint query the baseline was produced with). Expect:
--    exactly slot_is_free and validate_booking_insert differ; the other ten
--    (assert_valid_booking_window, create_slot_hold, get_slot_availability,
--    lock_location_inventory, next_booking_code, protect_booking_columns,
--    release_expired_slot_holds, get_featured_parking,
--    get_public_parking_details, get_public_parking_overview) are identical.
--
--   select p.proname, md5(pg_get_functiondef(p.oid))
--   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--   where n.nspname = 'public' and p.proname in (
--     'assert_valid_booking_window','create_slot_hold','get_slot_availability',
--     'lock_location_inventory','next_booking_code','protect_booking_columns',
--     'release_expired_slot_holds','slot_is_free','validate_booking_insert',
--     'get_featured_parking','get_public_parking_details','get_public_parking_overview')
--   order by 1;
--
-- B. The seven new functions: SECURITY DEFINER, pinned search_path, volatility
--    (s = STABLE for the four read-only ones), and EXECUTE for service_role only:
--
--   select p.proname, p.prosecdef, p.provolatile, p.proconfig,
--          (select string_agg(coalesce(nullif(a.grantee,0)::regrole::text,'PUBLIC'), ',' order by a.grantee)
--             from aclexplode(p.proacl) a) as grantees
--   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--   where n.nspname = 'public' and p.proname in (
--     'booking_within_operating_hours','booking_request_problem','quote_booking',
--     'expire_stale_checkouts','create_checkout','cancel_checkout','get_checkout')
--   order by 1;
--
-- C. The index exists and is unique + partial:
--
--   select indexdef from pg_indexes
--   where schemaname='public' and indexname='slot_holds_one_active_per_user';
--
-- D. Baselines unchanged: policy count 44, legacy parking_bookings rows 18,
--    zero bookings / holds / payments (nothing is created by this migration).
-- =============================================================================
