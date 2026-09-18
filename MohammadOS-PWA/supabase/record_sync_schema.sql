-- MohammadOS record-level sync phase
-- Run after supabase/schema.sql and supabase/sync_schema.sql.
-- Snapshot sync remains available while this protocol is introduced.

create table if not exists public.sync_records (
  user_id uuid not null references auth.users(id) on delete cascade,
  entity text not null check (
    entity in (
      'habits',
      'courses',
      'courseSessions',
      'fixedEvents',
      'schedules',
      'dayLogs',
      'gates',
      'lifeWheelScores'
    )
  ),
  entity_id text not null check (length(trim(entity_id)) between 1 and 240),
  payload jsonb,
  version bigint not null default 1 check (version > 0),
  deleted_at timestamptz,
  updated_at timestamptz not null default now(),
  updated_by_device text not null check (length(trim(updated_by_device)) between 1 and 160),
  created_at timestamptz not null default now(),
  primary key (user_id, entity, entity_id)
);

create table if not exists public.sync_operations (
  user_id uuid not null references auth.users(id) on delete cascade,
  op_id text not null check (length(trim(op_id)) between 1 and 240),
  entity text not null,
  entity_id text not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  primary key (user_id, op_id)
);

-- This marker also records an intentionally empty workspace as initialized.
create table if not exists public.sync_baselines (
  user_id uuid primary key references auth.users(id) on delete cascade,
  format_version integer not null default 1 check (format_version > 0),
  seeded_at timestamptz not null default now(),
  seeded_by_device text not null check (length(trim(seeded_by_device)) between 1 and 160)
);

alter table public.sync_records enable row level security;
alter table public.sync_operations enable row level security;
alter table public.sync_baselines enable row level security;

revoke all on table public.sync_records from anon, authenticated;
grant select on table public.sync_records to authenticated;
revoke all on table public.sync_operations from anon, authenticated;
revoke all on table public.sync_baselines from anon, authenticated;
grant select on table public.sync_baselines to authenticated;

drop policy if exists "Users can read their own sync records" on public.sync_records;
create policy "Users can read their own sync records"
  on public.sync_records for select
  to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can read their own sync baseline" on public.sync_baselines;
create policy "Users can read their own sync baseline"
  on public.sync_baselines for select
  to authenticated
  using ((select auth.uid()) = user_id);

create or replace function public.get_sync_record_status()
returns jsonb
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  current_user_id uuid := (select auth.uid());
  baseline public.sync_baselines;
  record_count bigint;
  latest_record_at timestamptz;
begin
  if current_user_id is null then
    raise exception 'not_authenticated';
  end if;

  select *
    into baseline
    from public.sync_baselines
   where user_id = current_user_id;

  select count(*), max(updated_at)
    into record_count, latest_record_at
    from public.sync_records
   where user_id = current_user_id;

  return jsonb_build_object(
    'state', case
      when baseline.user_id is not null or record_count > 0 then 'seeded'
      else 'not_seeded'
    end,
    'seeded', (baseline.user_id is not null or record_count > 0),
    'formatVersion', coalesce(baseline.format_version, 1),
    'baselineAt', baseline.seeded_at,
    'seededByDevice', baseline.seeded_by_device,
    'recordCount', record_count,
    'latestRecordAt', latest_record_at
  );
end;
$$;

revoke all on function public.get_sync_record_status() from public;
revoke all on function public.get_sync_record_status() from anon;
grant execute on function public.get_sync_record_status() to authenticated;

create or replace function public.pull_sync_records(
  after_updated_at timestamptz,
  after_entity text,
  after_entity_id text,
  page_size integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  current_user_id uuid := (select auth.uid());
  page_size_value integer;
  page_records jsonb;
  returned_count integer;
  last_updated_at timestamptz;
  last_entity text;
  last_entity_id text;
begin
  if current_user_id is null then
    raise exception 'not_authenticated';
  end if;

  page_size_value := least(greatest(coalesce(page_size, 100), 1), 100);

  with page as (
    select entity, entity_id, payload, version, deleted_at,
           updated_at, updated_by_device
      from public.sync_records
     where user_id = current_user_id
       and (
         after_updated_at is null
         or updated_at > after_updated_at
         or (
           updated_at = after_updated_at
           and entity > coalesce(after_entity, '')
         )
         or (
           updated_at = after_updated_at
           and entity = coalesce(after_entity, '')
           and entity_id > coalesce(after_entity_id, '')
         )
       )
     order by updated_at, entity, entity_id
     limit page_size_value
  )
  select coalesce(
    jsonb_agg(
      to_jsonb(page)
      order by page.updated_at, page.entity, page.entity_id
    ),
    '[]'::jsonb
  )
    into page_records
    from page;

  returned_count := jsonb_array_length(page_records);

  if returned_count = page_size_value then
    select
      (item->>'updated_at')::timestamptz,
      item->>'entity',
      item->>'entity_id'
      into last_updated_at, last_entity, last_entity_id
    from jsonb_array_elements(page_records) as elements(item)
    order by
      (item->>'updated_at')::timestamptz desc,
      item->>'entity' desc,
      item->>'entity_id' desc
    limit 1;
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'records', page_records,
    'hasMore', returned_count = page_size_value,
    'nextCursor', case
      when returned_count = page_size_value then jsonb_build_object(
        'updatedAt', last_updated_at,
        'entity', last_entity,
        'entityId', last_entity_id
      )
      else null
    end
  );
end;
$$;

revoke all on function public.pull_sync_records(timestamptz, text, text, integer) from public;
revoke all on function public.pull_sync_records(timestamptz, text, text, integer) from anon;
grant execute on function public.pull_sync_records(timestamptz, text, text, integer) to authenticated;

create or replace function public.seed_sync_records(
  snapshot_payload jsonb,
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
  table_entry record;
  record_entry jsonb;
  entity_name text;
  entity_id_value text;
  payload_value jsonb;
  payload_violation text;
  seeded_at_value timestamptz := now();
  inserted_baseline_count integer;
  existing_record_count bigint;
  inserted_record_count bigint := 0;
  validated_record_count bigint := 0;
begin
  if current_user_id is null then
    raise exception 'not_authenticated';
  end if;

  if jsonb_typeof(snapshot_payload) is distinct from 'object'
    or jsonb_typeof(snapshot_payload->'formatVersion') is distinct from 'number'
    or snapshot_payload->>'formatVersion' is distinct from '1'
    or jsonb_typeof(snapshot_payload->'tables') is distinct from 'object'
    or not (
      snapshot_payload->'tables' ? 'habits'
      and snapshot_payload->'tables' ? 'courses'
      and snapshot_payload->'tables' ? 'courseSessions'
      and snapshot_payload->'tables' ? 'fixedEvents'
      and snapshot_payload->'tables' ? 'schedules'
      and snapshot_payload->'tables' ? 'dayLogs'
      and snapshot_payload->'tables' ? 'gates'
      and snapshot_payload->'tables' ? 'lifeWheelScores'
    )
  then
    raise exception 'invalid_sync_baseline';
  end if;

  if octet_length(snapshot_payload::text) > 5 * 1024 * 1024 then
    raise exception 'sync_baseline_too_large';
  end if;

  if device_id is null or length(trim(device_id)) not between 1 and 160 then
    raise exception 'invalid_sync_device';
  end if;

  -- Validate the complete baseline before creating the marker or writing any
  -- records. The function call is transactional, and this preflight makes the
  -- all-or-nothing property explicit at the server trust boundary.
  for table_entry in
    select key, value
      from jsonb_each(snapshot_payload->'tables')
  loop
    entity_name := table_entry.key;
    if entity_name not in (
      'habits',
      'courses',
      'courseSessions',
      'fixedEvents',
      'schedules',
      'dayLogs',
      'gates',
      'lifeWheelScores'
    ) then
      raise exception 'invalid_sync_entity';
    end if;

    if jsonb_typeof(table_entry.value) is distinct from 'array' then
      raise exception 'invalid_sync_entity_records';
    end if;

    for record_entry in
      select value
        from jsonb_array_elements(table_entry.value)
    loop
      entity_id_value := nullif(trim(record_entry->>'entityId'), '');
      payload_value := record_entry->'payload';

      if entity_id_value is null
        or length(entity_id_value) > 240
        or jsonb_typeof(payload_value) is distinct from 'object'
      then
        raise exception 'invalid_sync_record';
      end if;

      payload_violation := public.sync_payload_violation(entity_name, payload_value);
      if payload_violation is not null then
        raise exception 'invalid_sync_record: %', payload_violation;
      end if;

      validated_record_count := validated_record_count + 1;
      if validated_record_count > 10000 then
        raise exception 'too_many_sync_records';
      end if;
    end loop;
  end loop;

  select count(*)
    into existing_record_count
    from public.sync_records
   where user_id = current_user_id;

  if exists (
    select 1
      from public.sync_baselines
     where user_id = current_user_id
  ) or existing_record_count > 0 then
    return jsonb_build_object(
      'status', 'already_seeded',
      'recordCount', existing_record_count
    );
  end if;

  insert into public.sync_baselines (
    user_id, format_version, seeded_at, seeded_by_device
  )
  values (
    current_user_id, 1, seeded_at_value, trim(device_id)
  )
  on conflict (user_id) do nothing;

  get diagnostics inserted_baseline_count = row_count;
  if inserted_baseline_count = 0 then
    return jsonb_build_object(
      'status', 'already_seeded',
      'recordCount', existing_record_count
    );
  end if;

  for table_entry in
    select key, value
      from jsonb_each(snapshot_payload->'tables')
  loop
    entity_name := table_entry.key;
    if entity_name not in (
      'habits',
      'courses',
      'courseSessions',
      'fixedEvents',
      'schedules',
      'dayLogs',
      'gates',
      'lifeWheelScores'
    ) then
      raise exception 'invalid_sync_entity';
    end if;

    if jsonb_typeof(table_entry.value) is distinct from 'array' then
      raise exception 'invalid_sync_entity_records';
    end if;

    for record_entry in
      select value
        from jsonb_array_elements(table_entry.value)
    loop
      entity_id_value := nullif(trim(record_entry->>'entityId'), '');
      payload_value := record_entry->'payload';

      if entity_id_value is null
        or length(entity_id_value) > 240
        or jsonb_typeof(payload_value) is distinct from 'object'
      then
        raise exception 'invalid_sync_record';
      end if;

      inserted_record_count := inserted_record_count + 1;
      if inserted_record_count > 10000 then
        raise exception 'too_many_sync_records';
      end if;

      insert into public.sync_records (
        user_id, entity, entity_id, payload, version, deleted_at,
        updated_at, updated_by_device
      )
      values (
        current_user_id, entity_name, entity_id_value, payload_value, 1,
        null, seeded_at_value, trim(device_id)
      );
    end loop;
  end loop;

  return jsonb_build_object(
    'status', 'seeded',
    'recordCount', inserted_record_count,
    'seededAt', seeded_at_value
  );
end;
$$;

revoke all on function public.seed_sync_records(jsonb, text) from public;
revoke all on function public.seed_sync_records(jsonb, text) from anon;
grant execute on function public.seed_sync_records(jsonb, text) to authenticated;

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

revoke all on function public.apply_sync_mutations(jsonb, text) from public;
revoke all on function public.apply_sync_mutations(jsonb, text) from anon;
grant execute on function public.apply_sync_mutations(jsonb, text) to authenticated;
