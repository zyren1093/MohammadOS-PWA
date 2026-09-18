-- D1.10 — LIVE INSPECTION QUERIES (read-only)
-- Run in Supabase SQL Editor against the LIVE project.
-- Expected outputs are inline. Any mismatch = deployment drift (report it).

-- 1) RLS enabled state for every exposed table
--    EXPECTED: relrowsecurity = true for all rows below
select c.relname as table_name, c.relrowsecurity as rls_enabled
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname in ('profiles','access_requests','sync_snapshots',
                    'sync_records','sync_operations','sync_baselines')
order by c.relname;

-- 2) Every RLS policy on sync tables
--    EXPECTED: authenticated-scoped policies with auth.uid() predicates
select tablename, policyname, cmd, roles, qual, with_check
from pg_policies
where schemaname = 'public' and tablename like 'sync%'
order by tablename, policyname;

-- 3) Table grants (grant vs RLS distinction — §12/§22)
--    EXPECTED: anon has NO privileges on sync_* ; authenticated has only
--    what the SQL files grant (e.g. SELECT on sync_records/sync_baselines)
select table_name, grantee, privilege_type
from information_schema.role_table_grants
where table_schema = 'public'
  and table_name in ('profiles','access_requests','sync_snapshots',
                     'sync_records','sync_operations','sync_baselines')
order by table_name, grantee, privilege_type;

-- 4) Function hardening: security definer + exact empty search_path + grants
--    EXPECTED: prosecdef = true, proconfig contains search_path="",
--    proacl without PUBLIC/anon execute (except where SQL intends it)
select p.proname,
       p.prosecdef,
       p.proconfig,
       p.proacl,
       case when p.prosecdef and p.proconfig @> array['search_path=""']
            then 'exact-empty'
            when p.prosecdef then 'FINDING: search_path is not exactly empty'
            else 'invoker'
       end as search_path_state
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('get_sync_record_status','pull_sync_records','seed_sync_records',
                    'apply_sync_mutations','save_sync_snapshot','review_access_request',
                    'touch_profile_presence','update_own_profile','is_owner',
                    'handle_new_auth_user')
order by p.proname;

-- 4b) Internal H7 helpers: invoker functions, exact empty search_path, no client EXECUTE
select p.proname,
       p.prosecdef,
       p.proconfig,
       p.proacl,
       case p.proname
         when 'sync_is_canonical_date' then has_function_privilege('public', 'public.sync_is_canonical_date(text)', 'EXECUTE')
         when 'sync_payload_violation' then has_function_privilege('public', 'public.sync_payload_violation(text,jsonb)', 'EXECUTE')
         when 'sync_snapshot_violation' then has_function_privilege('public', 'public.sync_snapshot_violation(jsonb)', 'EXECUTE')
       end as public_exec,
       case p.proname
         when 'sync_is_canonical_date' then has_function_privilege('anon', 'public.sync_is_canonical_date(text)', 'EXECUTE')
         when 'sync_payload_violation' then has_function_privilege('anon', 'public.sync_payload_violation(text,jsonb)', 'EXECUTE')
         when 'sync_snapshot_violation' then has_function_privilege('anon', 'public.sync_snapshot_violation(jsonb)', 'EXECUTE')
       end as anon_exec,
       case p.proname
         when 'sync_is_canonical_date' then has_function_privilege('authenticated', 'public.sync_is_canonical_date(text)', 'EXECUTE')
         when 'sync_payload_violation' then has_function_privilege('authenticated', 'public.sync_payload_violation(text,jsonb)', 'EXECUTE')
         when 'sync_snapshot_violation' then has_function_privilege('authenticated', 'public.sync_snapshot_violation(jsonb)', 'EXECUTE')
       end as auth_exec
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('sync_is_canonical_date','sync_payload_violation',
                    'sync_snapshot_violation')
order by p.proname;

-- 4c) The baseline-seed RPC is part of the five-function contract and must
-- use the same server-side payload validator as apply_sync_mutations.
select p.proname,
       p.prosecdef,
       p.proconfig,
       position('sync_payload_violation' in p.prosrc) as refs_h7_violation,
       case when p.prosecdef and p.proconfig @> array['search_path=""']
            and position('sync_payload_violation' in p.prosrc) > 0
            then 'validated-and-pinned'
            else 'FINDING: seed contract incomplete'
       end as seed_contract_state
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname = 'seed_sync_records';

-- 5) Sync table inventory vs repository SQL
--    EXPECTED exactly: sync_records, sync_operations, sync_baselines, sync_snapshots
select table_name, table_type
from information_schema.tables
where table_schema = 'public' and table_name like 'sync%'
order by table_name;

-- 6) Columns of sync_records vs repository contract
--    EXPECTED: user_id, entity, entity_id, payload jsonb, version bigint,
--    deleted_at timestamptz, updated_at, updated_by_device, created_at
select column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public' and table_name = 'sync_records'
order by ordinal_position;

-- 8) Function bodies (for diff against repository SQL)
--    Run per function and compare with supabase/*.sql definitions:
--    EXPECTED: body matches the current repository file (including the
--    H7 payload contract inside apply_sync_mutations)
select pg_get_functiondef('public.save_sync_snapshot(jsonb,bigint,text)'::regprocedure);
select pg_get_functiondef('public.apply_sync_mutations(jsonb,text)'::regprocedure);
select pg_get_functiondef('public.pull_sync_records(timestamptz,text,text,integer)'::regprocedure);
select pg_get_functiondef('public.get_sync_record_status()'::regprocedure);

-- 7) Test residue check (after any live testing)
--    EXPECTED: zero rows — no test records may remain
select count(*) as test_residue from public.sync_records
where updated_by_device = 'test' or entity_id like '2026-01-%';
