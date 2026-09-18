-- MohammadOS secure cloud snapshot phase
-- Run once in Supabase SQL Editor after the existing schema.sql.
-- The browser uses only the publishable key; RLS and this RPC enforce ownership.

create table if not exists public.sync_snapshots (
  user_id uuid primary key references auth.users(id) on delete cascade,
  payload jsonb not null,
  version bigint not null default 1 check (version > 0),
  updated_at timestamptz not null default now(),
  updated_by_device text not null check (length(trim(updated_by_device)) between 1 and 160),
  created_at timestamptz not null default now()
);

alter table public.sync_snapshots enable row level security;

revoke all on table public.sync_snapshots from anon, authenticated;
grant select on table public.sync_snapshots to authenticated;

drop policy if exists "Users can read their own sync snapshot" on public.sync_snapshots;
create policy "Users can read their own sync snapshot"
  on public.sync_snapshots for select
  to authenticated
  using ((select auth.uid()) is not null and (select auth.uid()) = user_id);

-- Shared server-side contract for Civil Dates and sync payloads.
-- These helpers are intentionally internal: snapshot and record RPCs call
-- them, but clients must not execute them directly.
create or replace function public.sync_is_canonical_date(value text)
returns boolean
language plpgsql
security invoker
set search_path = ''
immutable
as $$
begin
  if value is null or value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    return false;
  end if;
  return to_char(to_date(value, 'YYYY-MM-DD'), 'YYYY-MM-DD') = value;
end;
$$;

create or replace function public.sync_payload_violation(
  entity_name text,
  payload_value jsonb
)
returns text
language plpgsql
security invoker
set search_path = ''
stable
as $$
begin
  if payload_value is null then
    return null;
  end if;

  if octet_length(payload_value::text) > 262144 then
    return 'payload_too_large';
  end if;

  if entity_name in ('dayLogs', 'courseSessions') then
    if not public.sync_is_canonical_date(payload_value->>'date') then
      return 'invalid_date';
    end if;
  end if;

  if entity_name = 'dayLogs' then
    if payload_value ? 'status'
       and payload_value->>'status' is not null
       and payload_value->>'status' not in ('active', 'frozen') then
      return 'invalid_status';
    end if;
    if payload_value ? 'year' and payload_value->>'year' is not null then
      if jsonb_typeof(payload_value->'year') is distinct from 'number'
         or payload_value->>'year' !~ '^[0-9]{4}$' then
        return 'invalid_year';
      end if;
      if payload_value->>'year' <> split_part(payload_value->>'date', '-', 1) then
        return 'invalid_year';
      end if;
    end if;
    if payload_value ? 'month' and payload_value->>'month' is not null then
      if jsonb_typeof(payload_value->'month') is distinct from 'number'
         or payload_value->>'month' !~ '^[0-9]{1,2}$' then
        return 'invalid_month';
      end if;
      if (payload_value->>'month')::int not between 1 and 12 then
        return 'invalid_month';
      end if;
      if (payload_value->>'month')::int <> split_part(payload_value->>'date', '-', 2)::int then
        return 'invalid_month';
      end if;
    end if;
  end if;

  if entity_name = 'courseSessions' then
    if payload_value->>'status' is distinct from 'completed' then
      return 'invalid_status';
    end if;
  end if;

  if entity_name = 'habits' then
    if payload_value ? 'date' and not public.sync_is_canonical_date(payload_value->>'date') then
      return 'invalid_date';
    end if;
    if payload_value ? 'lastEmaDate'
       and payload_value->>'lastEmaDate' is not null
       and not public.sync_is_canonical_date(payload_value->>'lastEmaDate') then
      return 'invalid_lastEmaDate';
    end if;
  end if;

  if entity_name = 'schedules' then
    if payload_value ? 'dateKey'
       and payload_value->>'dateKey' is not null
       and not public.sync_is_canonical_date(payload_value->>'dateKey') then
      return 'invalid_dateKey';
    end if;
    if payload_value ? 'startDate'
       and payload_value->>'startDate' is not null
       and not public.sync_is_canonical_date(payload_value->>'startDate') then
      return 'invalid_startDate';
    end if;
    if payload_value ? 'endDate'
       and payload_value->>'endDate' is not null
       and not public.sync_is_canonical_date(payload_value->>'endDate') then
      return 'invalid_endDate';
    end if;
  end if;

  if entity_name = 'gates' then
    if payload_value ? 'deadline'
       and payload_value->>'deadline' is not null
       and not public.sync_is_canonical_date(payload_value->>'deadline') then
      return 'invalid_deadline';
    end if;
  end if;

  if entity_name = 'lifeWheelScores' then
    if payload_value ? 'startDate'
       and payload_value->>'startDate' is not null
       and not public.sync_is_canonical_date(payload_value->>'startDate') then
      return 'invalid_startDate';
    end if;
    if payload_value ? 'endDate'
       and payload_value->>'endDate' is not null
       and not public.sync_is_canonical_date(payload_value->>'endDate') then
      return 'invalid_endDate';
    end if;
    if payload_value ? 'year' then
      if payload_value->>'year' is null
         or jsonb_typeof(payload_value->'year') is distinct from 'number'
         or payload_value->>'year' !~ '^[0-9]{4}$' then
        return 'invalid_year';
      end if;
      if payload_value ? 'startDate'
         and payload_value->>'startDate' is not null
         and payload_value->>'year' <> split_part(payload_value->>'startDate', '-', 1) then
        return 'invalid_year';
      end if;
    end if;
    if payload_value ? 'month' then
      if payload_value->>'month' is null
         or jsonb_typeof(payload_value->'month') is distinct from 'number'
         or payload_value->>'month' !~ '^[0-9]{1,2}$' then
        return 'invalid_month';
      end if;
      if (payload_value->>'month')::int not between 1 and 12 then
        return 'invalid_month';
      end if;
      if payload_value ? 'startDate'
         and payload_value->>'startDate' is not null
         and (payload_value->>'month')::int <> split_part(payload_value->>'startDate', '-', 2)::int then
        return 'invalid_month';
      end if;
    end if;
  end if;

  return null;
end;
$$;

create or replace function public.sync_snapshot_violation(snapshot_payload jsonb)
returns text
language plpgsql
security invoker
set search_path = ''
stable
as $$
declare
  tables_value jsonb;
  table_name text;
  record_value jsonb;
  payload_violation text;
  required_tables constant text[] := array[
    'habits', 'courses', 'courseSessions', 'fixedEvents',
    'schedules', 'dayLogs', 'gates', 'lifeWheelScores'
  ];
begin
  if jsonb_typeof(snapshot_payload) is distinct from 'object'
     or jsonb_typeof(snapshot_payload->'formatVersion') is distinct from 'number'
     or snapshot_payload->>'formatVersion' is distinct from '1'
     or jsonb_typeof(snapshot_payload->'tables') is distinct from 'object' then
    return 'invalid_sync_snapshot';
  end if;

  if octet_length(snapshot_payload::text) > 5 * 1024 * 1024 then
    return 'sync_snapshot_too_large';
  end if;

  tables_value := snapshot_payload->'tables';
  for table_name in
    select key from jsonb_each(tables_value)
  loop
    if not (table_name = any(required_tables)) then
      return 'invalid_sync_snapshot_tables';
    end if;
  end loop;

  foreach table_name in array required_tables loop
    if not (tables_value ? table_name)
       or jsonb_typeof(tables_value->table_name) is distinct from 'array' then
      return 'invalid_sync_snapshot_tables';
    end if;

    for record_value in
      select value from jsonb_array_elements(tables_value->table_name)
    loop
      if jsonb_typeof(record_value) is distinct from 'object' then
        return 'invalid_sync_record';
      end if;
      payload_violation := public.sync_payload_violation(table_name, record_value);
      if payload_violation is not null then
        return payload_violation;
      end if;
    end loop;
  end loop;

  return null;
end;
$$;

revoke all on function public.sync_is_canonical_date(text) from public;
revoke all on function public.sync_is_canonical_date(text) from anon;
revoke all on function public.sync_is_canonical_date(text) from authenticated;
revoke all on function public.sync_payload_violation(text, jsonb) from public;
revoke all on function public.sync_payload_violation(text, jsonb) from anon;
revoke all on function public.sync_payload_violation(text, jsonb) from authenticated;
revoke all on function public.sync_snapshot_violation(jsonb) from public;
revoke all on function public.sync_snapshot_violation(jsonb) from anon;
revoke all on function public.sync_snapshot_violation(jsonb) from authenticated;

create or replace function public.save_sync_snapshot(
  next_payload jsonb,
  expected_version bigint,
  device_id text
)
returns public.sync_snapshots
language plpgsql
security definer
set search_path = ''
volatile
as $$
declare
  current_snapshot public.sync_snapshots;
  saved_snapshot public.sync_snapshots;
  next_version bigint;
  current_user_id uuid := (select auth.uid());
  snapshot_violation text;
begin
  if current_user_id is null then
    raise exception 'not_authenticated';
  end if;

  snapshot_violation := public.sync_snapshot_violation(next_payload);
  if snapshot_violation is not null then
    raise exception 'invalid_sync_snapshot: %', snapshot_violation;
  end if;

  if device_id is null or length(trim(device_id)) not between 1 and 160 then
    raise exception 'invalid_sync_device';
  end if;

  select *
  into current_snapshot
  from public.sync_snapshots
  where user_id = current_user_id
  for update;

  if current_snapshot.user_id is not null then
    if expected_version is null or expected_version <> current_snapshot.version then
      raise exception 'sync_conflict';
    end if;
    next_version := current_snapshot.version + 1;
  else
    if expected_version is not null and expected_version <> 0 then
      raise exception 'sync_conflict';
    end if;
    next_version := 1;
  end if;

  if current_snapshot.user_id is not null then
    update public.sync_snapshots
       set payload = next_payload,
           version = next_version,
           updated_at = now(),
           updated_by_device = trim(device_id)
     where user_id = current_user_id
       and version = current_snapshot.version
    returning * into saved_snapshot;
  else
    insert into public.sync_snapshots (
      user_id, payload, version, updated_at, updated_by_device
    )
    values (
      current_user_id, next_payload, next_version, now(), trim(device_id)
    )
    on conflict (user_id) do nothing
    returning * into saved_snapshot;
  end if;

  if saved_snapshot.user_id is null then
    raise exception 'sync_conflict';
  end if;

  return saved_snapshot;
end;
$$;

revoke all on function public.save_sync_snapshot(jsonb, bigint, text) from public;
revoke all on function public.save_sync_snapshot(jsonb, bigint, text) from anon;
grant execute on function public.save_sync_snapshot(jsonb, bigint, text) to authenticated;
