-- ============================================================
-- D1.10-D2 — MINIMAL PRODUCTION PATCH (REVIEW BEFORE EXECUTE)
-- This patch is the minimal delta between the live Supabase deployment
-- and the repository source of truth, per the D2 pre-flight protocol.
-- It is idempotent and transactional.
--
-- SCOPE (the minimal security/contract delta — everything else stays untouched):
--   1. grant certification/correction for the 4 sync RPCs
--      (fixes the measured save_sync_snapshot anon-EXECUTE drift)
--   2. install/replace the 3 internal H7 validation helpers
--   3. replace save_sync_snapshot with the validated, pinned version
--   4. replace ONLY apply_sync_mutations (installs the H7 payload contract)
--
-- EXPLICITLY NOT TOUCHED: sync_* tables, their columns/indexes/policies,
-- profiles/access_requests, pull_sync_records/get_sync_record_status bodies,
-- the on_auth_user_created trigger,
-- drafts/events/logs and every other schema object.
--
-- EXECUTE INSIDE ONE TRANSACTION (atomic — all-or-nothing).
-- ============================================================

begin;

-- ── 1) privilege certification for the 4 sync RPCs (exact signatures) ──
-- Current live evidence: anon is denied on all but save_sync_snapshot
-- (P0001 proves anon reached the body). These statements force the
-- intended end-state regardless of the drifted intermediate state and are
-- no-ops where the state is already correct.

revoke all on function public.get_sync_record_status() from public;
revoke all on function public.get_sync_record_status() from anon;
grant execute on function public.get_sync_record_status() to authenticated;

revoke all on function public.apply_sync_mutations(jsonb, text) from public;
revoke all on function public.apply_sync_mutations(jsonb, text) from anon;
grant execute on function public.apply_sync_mutations(jsonb, text) to authenticated;

revoke all on function public.pull_sync_records(timestamptz, text, text, integer) from public;
revoke all on function public.pull_sync_records(timestamptz, text, text, integer) from anon;
grant execute on function public.pull_sync_records(timestamptz, text, text, integer) to authenticated;

-- THE DRIFT FIX: live anon reached this function's body (P0001), while the
-- repository SQL revokes it from public and grants it only to authenticated.
-- Revoke from public AND anon (the anon revoke is a defensive no-op if anon
-- only inherited the PUBLIC grant) and grant to authenticated — the exact
-- intended end-state, provable afterwards via has_function_privilege.
revoke all on function public.save_sync_snapshot(jsonb, bigint, text) from public;
revoke all on function public.save_sync_snapshot(jsonb, bigint, text) from anon;
grant execute on function public.save_sync_snapshot(jsonb, bigint, text) to authenticated;

-- ── 2) internal H7 helpers: canonical Civil Date and payload contracts ──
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

revoke all on function public.sync_is_canonical_date(text) from public;
revoke all on function public.sync_is_canonical_date(text) from anon;
revoke all on function public.sync_is_canonical_date(text) from authenticated;
-- no grant: the helper is an internal implementation detail of the definer
-- RPCs and must not be directly callable by clients.

-- ── 3) H7 helper: per-entity payload contract ──
create or replace function public.sync_payload_violation(entity_name text, payload_value jsonb)
returns text
language plpgsql
security invoker
set search_path = ''
stable
as $$
begin
  if payload_value is null then
    return null; -- deletes carry no payload
  end if;

  if octet_length(payload_value::text) > 262144 then
    return 'payload_too_large';
  end if;

  if entity_name in ('dayLogs', 'courseSessions') then
    if not public.sync_is_canonical_date(payload_value->>'date') then
      return 'invalid_date';
    end if;
  end if;

  if entity_name = 'courseSessions' then
    if payload_value->>'status' is distinct from 'completed' then
      return 'invalid_status';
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

revoke all on function public.sync_payload_violation(text, jsonb) from public;
revoke all on function public.sync_payload_violation(text, jsonb) from anon;
revoke all on function public.sync_payload_violation(text, jsonb) from authenticated;
-- no grant: internal helper (same rationale).

-- ── 4) H7 helper: complete snapshot contract ──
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

revoke all on function public.sync_snapshot_violation(jsonb) from public;
revoke all on function public.sync_snapshot_violation(jsonb) from anon;
revoke all on function public.sync_snapshot_violation(jsonb) from authenticated;

-- ── 5) replace save_sync_snapshot with the validated, pinned version ──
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

-- ── 6) replace ONLY apply_sync_mutations (installs the H7 gate) ──
-- CREATE OR REPLACE preserves the function's existing ACL and ownership.
-- Signature is unchanged, so no client signature change occurs.
create or replace function public.apply_sync_mutations(
  next_mutations jsonb,
  device_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
volatile
as $$
declare
  current_user_id uuid := (select auth.uid());
  mutation jsonb;
  current_record public.sync_records;
  incoming_op_id text;
  entity_name text;
  entity_id_value text;
  operation_name text;
  payload_value jsonb;
  base_version_value bigint;
  next_version bigint;
  stored_operation jsonb;
  operation_result jsonb;
  operation_fingerprint text;
  accepted jsonb := '[]'::jsonb;
  conflicts jsonb := '[]'::jsonb;
  payload_violation text;
begin
  if current_user_id is null then
    raise exception 'not_authenticated';
  end if;

  if jsonb_typeof(next_mutations) is distinct from 'array' then
    raise exception 'invalid_sync_mutations';
  end if;

  if jsonb_array_length(next_mutations) > 50 then
    raise exception 'too_many_sync_mutations';
  end if;

  if device_id is null or length(trim(device_id)) not between 1 and 160 then
    raise exception 'invalid_sync_device';
  end if;

  -- Serialize all mutation batches for one authenticated owner. This is
  -- required for CAS correctness when two transactions concurrently create
  -- the same previously absent record with baseVersion = 0; a row lock alone
  -- cannot lock a row that does not exist yet.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(current_user_id::text, 0)
  );

  for mutation in select value from jsonb_array_elements(next_mutations)
  loop
    incoming_op_id := nullif(trim(mutation->>'opId'), '');
    entity_name := nullif(trim(mutation->>'entity'), '');
    entity_id_value := nullif(trim(mutation->>'entityId'), '');
    operation_name := nullif(trim(mutation->>'operation'), '');
    payload_value := mutation->'payload';

    if mutation ? 'baseVersion'
      and (
        jsonb_typeof(mutation->'baseVersion') not in ('number', 'null')
        or (
          jsonb_typeof(mutation->'baseVersion') = 'number'
          and (
            mutation->>'baseVersion' !~ '^[0-9]+$'
            or length(mutation->>'baseVersion') > 19
            or (
              length(mutation->>'baseVersion') = 19
              and mutation->>'baseVersion' > '9223372036854775807'
            )
          )
        )
      )
    then
      conflicts := conflicts || jsonb_build_array(jsonb_build_object(
        'opId', coalesce(incoming_op_id, 'unknown'),
        'reason', 'invalid_mutation'
      ));
      continue;
    end if;

    base_version_value := case
      when jsonb_typeof(mutation->'baseVersion') = 'number'
        then (mutation->>'baseVersion')::bigint
      else null
    end;

    if incoming_op_id is null
      or entity_name is null
      or entity_id_value is null
      or operation_name is null
      or operation_name not in ('upsert', 'delete')
      or entity_name not in (
        'habits', 'courses', 'courseSessions', 'fixedEvents',
        'schedules', 'dayLogs', 'gates', 'lifeWheelScores'
      )
      or length(incoming_op_id) > 240
      or length(entity_id_value) > 240
      or (
        operation_name = 'upsert'
        and jsonb_typeof(payload_value) is distinct from 'object'
      )
    then
      conflicts := conflicts || jsonb_build_array(jsonb_build_object(
        'opId', coalesce(incoming_op_id, 'unknown'),
        'reason', 'invalid_mutation'
      ));
      continue;
    end if;

    operation_fingerprint := md5(
      current_user_id::text || E'\x1f' ||
      entity_name || E'\x1f' ||
      entity_id_value || E'\x1f' ||
      operation_name || E'\x1f' ||
      coalesce(payload_value::text, 'null') || E'\x1f' ||
      coalesce(base_version_value::text, 'null')
    );

    stored_operation := null;
    select result
      into stored_operation
     from public.sync_operations
     where user_id = current_user_id
       and sync_operations.op_id = incoming_op_id;

    if stored_operation is not null then
      -- Legacy operation rows predate fingerprints and cannot prove that a
      -- replay carries the same immutable mutation identity. Fail closed
      -- rather than accepting an unverified operation-id reuse.
      if not (stored_operation ? 'fingerprint')
        or stored_operation->>'fingerprint' is distinct from operation_fingerprint
      then
        conflicts := conflicts || jsonb_build_array(jsonb_build_object(
          'opId', incoming_op_id,
          'reason', 'operation_id_conflict'
        ));
      else
        accepted := accepted || jsonb_build_array(stored_operation - 'fingerprint');
      end if;
      continue;
    end if;

    select *
      into current_record
      from public.sync_records
     where user_id = current_user_id
       and entity = entity_name
       and entity_id = entity_id_value
     for update;

    -- D1.10-H7: untrusted payload must satisfy the domain contract before
    -- any version bookkeeping happens.
    if operation_name = 'upsert' then
      payload_violation := public.sync_payload_violation(entity_name, payload_value);
      if payload_violation is not null then
        conflicts := conflicts || jsonb_build_array(jsonb_build_object(
          'opId', incoming_op_id,
          'reason', payload_violation
        ));
        continue;
      end if;
    end if;

    if current_record.user_id is not null
      and base_version_value is null
    then
      conflicts := conflicts || jsonb_build_array(jsonb_build_object(
        'opId', incoming_op_id,
        'reason', 'base_version_required',
        'version', current_record.version
      ));
      continue;
    end if;

    if current_record.user_id is not null
      and base_version_value is not null
      and base_version_value <> current_record.version
    then
      conflicts := conflicts || jsonb_build_array(jsonb_build_object(
        'opId', incoming_op_id,
        'reason', 'sync_conflict',
        'version', current_record.version
      ));
      continue;
    end if;

    if current_record.user_id is null
      and base_version_value is not null
      and base_version_value <> 0
    then
      conflicts := conflicts || jsonb_build_array(jsonb_build_object(
        'opId', incoming_op_id,
        'reason', 'record_not_found'
      ));
      continue;
    end if;

    next_version := case
      when current_record.user_id is null then 1
      else current_record.version + 1
    end;

    insert into public.sync_records (
      user_id,
      entity,
      entity_id,
      payload,
      version,
      deleted_at,
      updated_at,
      updated_by_device
    )
    values (
      current_user_id,
      entity_name,
      entity_id_value,
      case when operation_name = 'delete' then null else payload_value end,
      next_version,
      case when operation_name = 'delete' then now() else null end,
      now(),
      trim(device_id)
    )
    on conflict (user_id, entity, entity_id) do update
      set payload = excluded.payload,
          version = excluded.version,
          deleted_at = excluded.deleted_at,
          updated_at = excluded.updated_at,
          updated_by_device = excluded.updated_by_device;

    operation_result := jsonb_build_object(
      'opId', incoming_op_id,
      'entity', entity_name,
      'entityId', entity_id_value,
      'version', next_version,
      'updatedAt', now(),
      'fingerprint', operation_fingerprint
    );
    insert into public.sync_operations (
      user_id, op_id, entity, entity_id, result
    )
    values (
      current_user_id, incoming_op_id, entity_name, entity_id_value, operation_result
    )
    on conflict (user_id, op_id) do nothing;
    accepted := accepted || jsonb_build_array(operation_result - 'fingerprint');
  end loop;

  return jsonb_build_object(
    'accepted', accepted,
    'conflicts', conflicts
  );
end;
$$;

-- ── 7) post-patch in-transaction assertions (fail the patch if wrong) ──
-- D2-REVIEW §5: REQUIRED (A complete, E, G) + USEFUL (B, C, F) assertions.
-- Any failure raises inside the transaction → full rollback.
do $patch_check$
declare
  rpcs text[] := array[
    'public.get_sync_record_status()',
    'public.apply_sync_mutations(jsonb,text)',
    'public.pull_sync_records(timestamptz,text,text,integer)',
    'public.save_sync_snapshot(jsonb,bigint,text)'
  ];
  fn text;
begin
  -- A: complete EXECUTE certification for all four RPCs
  foreach fn in array rpcs loop
    if (select has_function_privilege('anon', fn, 'EXECUTE')) then
      raise exception 'D2 check failed: anon must not EXECUTE %', fn;
    end if;
    if not (select has_function_privilege('authenticated', fn, 'EXECUTE')) then
      raise exception 'D2 check failed: authenticated must EXECUTE %', fn;
    end if;
  end loop;

  -- B: every patched RPC must remain SECURITY DEFINER with the exact empty
  -- search_path. The patch deliberately does not replace get/pull, so their
  -- catalog state is certified here instead of being assumed from source.
  if exists (
    select 1
      from pg_proc
     where oid in (
       'public.get_sync_record_status()'::regprocedure,
       'public.apply_sync_mutations(jsonb,text)'::regprocedure,
       'public.pull_sync_records(timestamptz,text,text,integer)'::regprocedure,
       'public.save_sync_snapshot(jsonb,bigint,text)'::regprocedure
     )
       and (
         not prosecdef
         or proconfig is null
         or not (proconfig @> array['search_path=""'])
       )
  ) then
    raise exception 'D2 check failed: every patched RPC must be SECURITY DEFINER with search_path=""';
  end if;

  -- B2: the replaced RPC must remain SECURITY DEFINER
  if not (select prosecdef from pg_proc
          where oid = 'public.apply_sync_mutations(jsonb,text)'::regprocedure) then
    raise exception 'D2 check failed: apply_sync_mutations must be SECURITY DEFINER';
  end if;

  -- C: its search_path must stay exactly empty
  if not (select proconfig @> array['search_path=""']
          from pg_proc where oid = 'public.apply_sync_mutations(jsonb,text)'::regprocedure) then
    raise exception 'D2 check failed: apply_sync_mutations search_path must be exactly empty';
  end if;

  -- D: H7 helpers exist
  if not exists (select 1 from pg_proc where oid = 'public.sync_payload_violation(text,jsonb)'::regprocedure) then
    raise exception 'D2 check failed: sync_payload_violation missing';
  end if;
  if not exists (select 1 from pg_proc where oid = 'public.sync_is_canonical_date(text)'::regprocedure) then
    raise exception 'D2 check failed: sync_is_canonical_date missing';
  end if;
  if not exists (select 1 from pg_proc where oid = 'public.sync_snapshot_violation(jsonb)'::regprocedure) then
    raise exception 'D2 check failed: sync_snapshot_violation missing';
  end if;

  -- E: the installed apply body actually contains the H7 gate.
  -- D2-FIX (live 42703): catalog columns like prosrc are only meaningful
  -- inside a query — the previous bare reference in the IF condition
  -- aborted the whole transaction (which then rolled back atomically).
  -- The EXISTS form below is the corrected, query-scoped equivalent.
  if exists (
    select 1 from pg_proc
    where oid = 'public.apply_sync_mutations(jsonb,text)'::regprocedure
      and position('sync_payload_violation' in prosrc) = 0
  ) then
    raise exception 'D2 check failed: H7 gate missing from installed apply body';
  end if;

  -- F: the violation helper actually uses the canonical-date helper
  if not exists (
    select 1 from pg_proc
    where oid = 'public.sync_payload_violation(text,jsonb)'::regprocedure
      and position('sync_is_canonical_date' in prosrc) > 0
  ) then
    raise exception 'D2 check failed: sync_payload_violation must use sync_is_canonical_date';
  end if;

  -- G: the snapshot RPC must use the shared snapshot validator and pinned path
  if exists (
    select 1 from pg_proc
    where oid = 'public.save_sync_snapshot(jsonb,bigint,text)'::regprocedure
      and (
        position('sync_snapshot_violation' in prosrc) = 0
        or not (proconfig @> array['search_path=""'])
      )
  ) then
    raise exception 'D2 check failed: save_sync_snapshot validation/search_path contract missing';
  end if;

  -- H: H7 helpers must not be directly callable by clients
  foreach fn in array array[
    'public.sync_is_canonical_date(text)',
    'public.sync_payload_violation(text,jsonb)',
    'public.sync_snapshot_violation(jsonb)'
  ] loop
    if (select has_function_privilege('anon', fn, 'EXECUTE'))
     or (select has_function_privilege('public', fn, 'EXECUTE')) then
      raise exception 'D2 check failed: helper % must not be client-executable', fn;
    end if;
  end loop;
end;
$patch_check$;

commit;
