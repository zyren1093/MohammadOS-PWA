-- D1.10-H8: RLS + RPC-boundary isolation proof (pgTAP).
--
-- Run with:  supabase test db
-- Requires:  pgtap, supabase_test_helpers, and the repository schema files.
-- The test runner must provision these extensions; this artifact does not
-- install or alter extensions.
--
-- This gate intentionally uses the RPC-only write model. The sync tables do
-- not grant client INSERT/UPDATE/DELETE. Ownership is derived by auth.uid()
-- inside the SECURITY DEFINER RPCs, so a caller cannot select another user's
-- namespace through a user_id argument.

begin;
select no_plan();

-- ── structural RLS and grants ────────────────────────────────────────────
select ok(
  (select relrowsecurity from pg_class where oid = 'public.profiles'::regclass),
  'profiles has RLS enabled'
);
select ok(
  (select relrowsecurity from pg_class where oid = 'public.access_requests'::regclass),
  'access_requests has RLS enabled'
);
select ok(
  (select relrowsecurity from pg_class where oid = 'public.sync_snapshots'::regclass),
  'sync_snapshots has RLS enabled'
);
select ok(
  (select relrowsecurity from pg_class where oid = 'public.sync_records'::regclass),
  'sync_records has RLS enabled'
);
select ok(
  (select relrowsecurity from pg_class where oid = 'public.sync_operations'::regclass),
  'sync_operations has RLS enabled'
);
select ok(
  (select relrowsecurity from pg_class where oid = 'public.sync_baselines'::regclass),
  'sync_baselines has RLS enabled'
);

select ok(
  not has_table_privilege('anon', 'public.sync_records', 'SELECT'),
  'anon cannot SELECT sync_records'
);
select ok(
  has_table_privilege('authenticated', 'public.sync_records', 'SELECT'),
  'authenticated has SELECT on sync_records for policy-filtered reads'
);
select ok(
  not has_table_privilege('authenticated', 'public.sync_records', 'INSERT'),
  'authenticated cannot INSERT sync_records directly'
);
select ok(
  not has_table_privilege('authenticated', 'public.sync_records', 'UPDATE'),
  'authenticated cannot UPDATE sync_records directly'
);
select ok(
  not has_table_privilege('authenticated', 'public.sync_records', 'DELETE'),
  'authenticated cannot DELETE sync_records directly'
);

-- ── function security and ACL boundary ───────────────────────────────────
create or replace function pg_temp.assert_definer_hardened(fn regproc, label text)
returns void
language plpgsql
as $$
declare
  prosecdef_ boolean;
  proconfig_ text[];
begin
  select prosecdef, proconfig
    into prosecdef_, proconfig_
    from pg_proc
   where oid = fn;
  if not prosecdef_ then
    raise exception '%: must be SECURITY DEFINER', label;
  end if;
  if proconfig_ is null or not exists (
    select 1 from unnest(proconfig_) cfg where cfg = 'search_path=""'
  ) then
    raise exception '%: search_path must be exactly empty', label;
  end if;
end;
$$;

select pg_temp.assert_definer_hardened(
  'public.get_sync_record_status()'::regprocedure,
  'get_sync_record_status'
);
select pg_temp.assert_definer_hardened(
  'public.apply_sync_mutations(jsonb,text)'::regprocedure,
  'apply_sync_mutations'
);
select pg_temp.assert_definer_hardened(
  'public.pull_sync_records(timestamptz,text,text,integer)'::regprocedure,
  'pull_sync_records'
);
select pg_temp.assert_definer_hardened(
  'public.seed_sync_records(jsonb,text)'::regprocedure,
  'seed_sync_records'
);
select pg_temp.assert_definer_hardened(
  'public.save_sync_snapshot(jsonb,bigint,text)'::regprocedure,
  'save_sync_snapshot'
);

select ok(
  not has_function_privilege('anon', 'public.get_sync_record_status()', 'EXECUTE'),
  'anon cannot EXECUTE get_sync_record_status'
);
select ok(
  has_function_privilege('authenticated', 'public.get_sync_record_status()', 'EXECUTE'),
  'authenticated can EXECUTE get_sync_record_status'
);
select ok(
  not has_function_privilege('anon', 'public.apply_sync_mutations(jsonb,text)', 'EXECUTE'),
  'anon cannot EXECUTE apply_sync_mutations'
);
select ok(
  has_function_privilege('authenticated', 'public.apply_sync_mutations(jsonb,text)', 'EXECUTE'),
  'authenticated can EXECUTE apply_sync_mutations'
);
select ok(
  not has_function_privilege('anon', 'public.pull_sync_records(timestamptz,text,text,integer)', 'EXECUTE'),
  'anon cannot EXECUTE pull_sync_records'
);
select ok(
  not has_function_privilege('anon', 'public.save_sync_snapshot(jsonb,bigint,text)', 'EXECUTE'),
  'anon cannot EXECUTE save_sync_snapshot'
);
select ok(
  not has_function_privilege('anon', 'public.seed_sync_records(jsonb,text)', 'EXECUTE'),
  'anon cannot EXECUTE seed_sync_records'
);
select ok(
  has_function_privilege('authenticated', 'public.seed_sync_records(jsonb,text)', 'EXECUTE'),
  'authenticated can EXECUTE seed_sync_records'
);
select ok(
  not has_function_privilege('anon', 'public.sync_is_canonical_date(text)', 'EXECUTE'),
  'anon cannot EXECUTE sync_is_canonical_date'
);
select ok(
  not has_function_privilege('authenticated', 'public.sync_payload_violation(text,jsonb)', 'EXECUTE'),
  'authenticated cannot EXECUTE internal payload helper'
);

-- ── D2/H7.3 validator regression probes ────────────────────────────────
-- These execute as the database test owner before the role is switched to
-- authenticated below. They protect the exact-table and numeric-shape
-- contracts that cannot be proven by source inspection alone.
select is(
  public.sync_snapshot_violation(
    jsonb_build_object(
      'formatVersion', 1,
      'tables', jsonb_build_object(
        'habits', '[]'::jsonb,
        'courses', '[]'::jsonb,
        'courseSessions', '[]'::jsonb,
        'fixedEvents', '[]'::jsonb,
        'schedules', '[]'::jsonb,
        'dayLogs', '[]'::jsonb,
        'gates', '[]'::jsonb,
        'lifeWheelScores', '[]'::jsonb,
        'unexpected', '[]'::jsonb
      )
    )
  ),
  'invalid_sync_snapshot_tables',
  'snapshot rejects unknown top-level table collections'
);
select is(
  public.sync_payload_violation(
    'dayLogs',
    jsonb_build_object('date', '2026-09-12', 'year', '2026', 'month', 9)
  ),
  'invalid_year',
  'dayLogs rejects string year hierarchy values'
);
select is(
  public.sync_payload_violation(
    'dayLogs',
    jsonb_build_object('date', '2026-09-12', 'year', 2026, 'month', '09')
  ),
  'invalid_month',
  'dayLogs rejects string month hierarchy values'
);
select is(
  public.sync_payload_violation(
    'lifeWheelScores',
    jsonb_build_object('startDate', '2026-09-12', 'month', 8)
  ),
  'invalid_month',
  'lifeWheelScores rejects a month inconsistent with startDate'
);

-- ── unauthenticated RPC denial ───────────────────────────────────────────
set local role authenticated;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select throws_ok(
  $$ select public.pull_sync_records(null, null, null, 100) $$,
  'P0001',
  'not_authenticated',
  'unauthenticated RPC call is denied'
);

-- ── two-user RPC isolation matrix ────────────────────────────────────────
create temporary table d2_test_users (
  user_a uuid not null,
  user_b uuid not null
);

do $$
declare
  user_a uuid;
  user_b uuid;
begin
  select supabase_test_helpers.create_test_user('d2-a@test.local') into user_a;
  select supabase_test_helpers.create_test_user('d2-b@test.local') into user_b;
  insert into d2_test_users(user_a, user_b) values (user_a, user_b);
end;
$$;

-- A writes its namespace through the RPC.
select set_config('request.jwt.claim.sub', user_a::text, true)
from d2_test_users;
select set_config('request.jwt.claim.role', 'authenticated', true);

-- Seed validation must fail before creating a baseline or any records.
select throws_ok(
  $$ select public.seed_sync_records(
    jsonb_build_object(
      'formatVersion', 1,
      'tables', jsonb_build_object(
        'habits', '[]'::jsonb,
        'courses', '[]'::jsonb,
        'courseSessions', '[]'::jsonb,
        'fixedEvents', '[]'::jsonb,
        'schedules', '[]'::jsonb,
        'dayLogs', jsonb_build_array(jsonb_build_object(
          'entityId', 'bad-date',
          'payload', jsonb_build_object(
            'date', '2026-02-30',
            'entries', jsonb_build_array(),
            'status', 'active'
          )
        )),
        'gates', '[]'::jsonb,
        'lifeWheelScores', '[]'::jsonb
      )
    ),
    'd2-test-device'
  ) $$,
  'P0001',
  'invalid_sync_record: invalid_date',
  'invalid seed is rejected before persistence'
);
select is(
  (select count(*)::bigint from public.sync_baselines
   where user_id = (select user_a from d2_test_users)),
  0::bigint,
  'invalid seed does not create a baseline'
);
select is(
  (public.seed_sync_records(
    jsonb_build_object(
      'formatVersion', 1,
      'tables', jsonb_build_object(
        'habits', '[]'::jsonb,
        'courses', '[]'::jsonb,
        'courseSessions', '[]'::jsonb,
        'fixedEvents', '[]'::jsonb,
        'schedules', '[]'::jsonb,
        'dayLogs', '[]'::jsonb,
        'gates', '[]'::jsonb,
        'lifeWheelScores', '[]'::jsonb
      )
    ),
    'd2-test-device'
  )->>'status'),
  'seeded',
  'valid empty seed creates the baseline marker'
);
select is(
  (
    public.apply_sync_mutations(
      jsonb_build_array(jsonb_build_object(
        'opId', 'd2-missing-operation',
        'entity', 'dayLogs',
        'entityId', 'missing-operation-key',
        'payload', jsonb_build_object(
          'date', '2026-09-12', 'entries', jsonb_build_array(), 'status', 'active'
        ),
        'baseVersion', 0
      )),
      'd2-test-device'
    )->'conflicts'->0->>'reason'
  ),
  'invalid_mutation',
  'missing operation is rejected without applying a mutation'
);
select is(
  (select count(*)::bigint from public.sync_records
   where user_id = (select user_a from d2_test_users)
     and entity_id = 'missing-operation-key'),
  0::bigint,
  'missing operation does not create a sync record'
);
select ok(
  jsonb_array_length(
    public.apply_sync_mutations(
      jsonb_build_array(jsonb_build_object(
        'opId', 'd2-a-create',
        'entity', 'dayLogs',
        'entityId', 'shared-isolation-key',
        'operation', 'upsert',
        'payload', jsonb_build_object(
          'date', '2026-09-12', 'entries', jsonb_build_array(), 'status', 'active'
        ),
        'baseVersion', 0
      )),
      'd2-test-device'
    )->'accepted'
  ) = 1,
  'User A can mutate its own namespace'
)
from d2_test_users;

-- B has no access to A's records; the RPC has no caller-controlled user_id.
select set_config('request.jwt.claim.sub', user_b::text, true)
from d2_test_users;
select ok(
  jsonb_array_length(
    public.pull_sync_records(null, null, null, 100)->'records'
  ) = 0,
  'User B cannot read User A records'
)
from d2_test_users;

-- B can create a same-key record in B's server-derived namespace.
select ok(
  jsonb_array_length(
    public.apply_sync_mutations(
      jsonb_build_array(jsonb_build_object(
        'opId', 'd2-b-create',
        'entity', 'dayLogs',
        'entityId', 'shared-isolation-key',
        'operation', 'upsert',
        'payload', jsonb_build_object(
          'date', '2026-09-13', 'entries', jsonb_build_array(), 'status', 'active'
        ),
        'baseVersion', 0
      )),
      'd2-test-device'
    )->'accepted'
  ) = 1,
  'User B can mutate its own namespace'
)
from d2_test_users;

-- A's caller-controlled key cannot target B: it updates A only.
select set_config('request.jwt.claim.sub', user_a::text, true)
from d2_test_users;
select ok(
  jsonb_array_length(
    public.apply_sync_mutations(
      jsonb_build_array(jsonb_build_object(
        'opId', 'd2-a-update',
        'entity', 'dayLogs',
        'entityId', 'shared-isolation-key',
        'operation', 'upsert',
        'payload', jsonb_build_object(
          'date', '2026-09-14', 'entries', jsonb_build_array(), 'status', 'active'
        ),
        'baseVersion', 1
      )),
      'd2-test-device'
    )->'accepted'
  ) = 1,
  'User A updates only its own namespace'
)
from d2_test_users;

select set_config('request.jwt.claim.sub', user_b::text, true)
from d2_test_users;
select is(
  (select (record->>'version')::integer
     from jsonb_array_elements(
       public.pull_sync_records(null, null, null, 100)->'records'
     ) as rows(record)
    where record->>'entity_id' = 'shared-isolation-key'),
  1,
  'User B record version remains unchanged after User A update'
);
select is(
  (select record->'payload'->>'date'
     from jsonb_array_elements(
       public.pull_sync_records(null, null, null, 100)->'records'
     ) as rows(record)
    where record->>'entity_id' = 'shared-isolation-key'),
  '2026-09-13',
  'User B payload remains unchanged after User A update'
);

select set_config('request.jwt.claim.sub', user_a::text, true)
from d2_test_users;
select is(
  (select record->'payload'->>'date'
     from jsonb_array_elements(
       public.pull_sync_records(null, null, null, 100)->'records'
     ) as rows(record)
    where record->>'entity_id' = 'shared-isolation-key'),
  '2026-09-14',
  'User A sees only its own updated payload'
);

-- ── helper existence and contract markers ────────────────────────────────
select ok(
  (select count(*) = 1 from pg_proc
    where oid = 'public.sync_is_canonical_date(text)'::regprocedure),
  'canonical-date helper exists exactly once'
);
select ok(
  (select count(*) = 1 from pg_proc
    where oid = 'public.sync_payload_violation(text,jsonb)'::regprocedure),
  'payload helper exists exactly once'
);
select ok(
  (select count(*) = 1 from pg_proc
    where oid = 'public.sync_snapshot_violation(jsonb)'::regprocedure),
  'snapshot helper exists exactly once'
);

select * from finish();
rollback;
