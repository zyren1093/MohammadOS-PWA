-- ============================================================
-- D1.10-D2 — PRE-DEPLOY LIVE SNAPSHOT v2 (READ-ONLY)
-- Run in: Supabase Dashboard → SQL Editor (runs as `postgres` role).
-- Purpose: capture the EXACT live production rollback baseline for D2.
--
-- v2 CORRECTIONS (reported, not silent — see H-PHASE report):
--   1. psql `\echo` meta-commands replaced with SELECT section markers
--      (the Supabase SQL Editor does not support psql meta-commands —
--      the v1 file would have aborted with a syntax error).
--   2. Per-protocol §1-§8 coverage extended: full function identity
--      (oid/owner/volatility/parallelism/kind), PUBLIC-vs-explicit ACL
--      distinction via aclexplode, pg_depend baseline, relforcerowsecurity,
--      per-table grants, service_role privileges, and a mechanical
--      EXPECTED-vs-ACTUAL auto-check section.
--   3. Every has_function_privilege/regprocedure call targets functions
--      CONFIRMED to exist live (42501 behavioral evidence) so the script
--      cannot abort mid-way on a missing object.
--   4. v3 FIX (22P02 live error): aclexplode().grantee/.grantor are OIDs —
--      the text comparison `grantee = 'PUBLIC'` was replaced with the
--      sentinel `grantee = 0::oid` and pg_get_userbyid() name resolution.
--
-- READ-ONLY: contains only SELECT statements. No DDL/DML.
-- Expected runtime: < 2 seconds. Output: ~10 result grids — SAVE ALL OF IT.
-- ============================================================

select '=== 1) FUNCTION IDENTITY (§1) — oid/owner/args/result/config ===' as section;

select p.oid,
       p.proname,
       pg_get_userbyid(p.proowner)                        as owner,
       pg_get_function_identity_arguments(p.oid)          as identity_arguments,
       pg_get_function_result(p.oid)                      as result_type,
       p.prosecdef                                        as security_definer,
       p.proconfig                                        as config,
       p.provolatile                                      as volatility,
       p.proparallel                                      as parallel_mode,
       p.prokind                                          as kind,
       p.proacl                                           as acl
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('get_sync_record_status','apply_sync_mutations',
                    'pull_sync_records','save_sync_snapshot',
                    'sync_is_canonical_date','sync_payload_violation',
                    'sync_snapshot_violation')
order by p.proname;

select '=== 2) EXACT FUNCTION BODIES (§2) — rollback baseline ===' as section;

select p.proname,
       pg_get_functiondef(p.oid) as definition,
       -- D2 validation B/F: H7-reference scan on every captured body
       case when position('sync_payload_violation' in p.prosrc) > 0
             or position('sync_is_canonical_date' in p.prosrc) > 0
            then 'H7-DETECTED' else 'PRE-H7' end as h7_marker
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('get_sync_record_status','apply_sync_mutations',
                    'pull_sync_records','save_sync_snapshot')
order by p.proname;
-- EXPECTED pre-D2: apply_sync_mutations => PRE-H7; the other three => PRE-H7.
-- If apply shows H7-DETECTED: STOP → "LIVE APPLY FUNCTION ALREADY CONTAINS H7".

select '=== 3) ACL MATRIX (§3) — PUBLIC vs anon vs authenticated vs service_role ===' as section;

select
  'get_sync_record_status' as fn,
  has_function_privilege('public',        'public.get_sync_record_status()', 'EXECUTE') as public_exec,
  has_function_privilege('anon',          'public.get_sync_record_status()', 'EXECUTE') as anon_exec,
  has_function_privilege('authenticated', 'public.get_sync_record_status()', 'EXECUTE') as auth_exec,
  has_function_privilege('service_role',  'public.get_sync_record_status()', 'EXECUTE') as service_exec
union all
select 'apply_sync_mutations',
  has_function_privilege('public',        'public.apply_sync_mutations(jsonb,text)', 'EXECUTE'),
  has_function_privilege('anon',          'public.apply_sync_mutations(jsonb,text)', 'EXECUTE'),
  has_function_privilege('authenticated', 'public.apply_sync_mutations(jsonb,text)', 'EXECUTE'),
  has_function_privilege('service_role',  'public.apply_sync_mutations(jsonb,text)', 'EXECUTE')
union all
select 'pull_sync_records',
  has_function_privilege('public',        'public.pull_sync_records(timestamptz,text,text,integer)', 'EXECUTE'),
  has_function_privilege('anon',          'public.pull_sync_records(timestamptz,text,text,integer)', 'EXECUTE'),
  has_function_privilege('authenticated', 'public.pull_sync_records(timestamptz,text,text,integer)', 'EXECUTE'),
  has_function_privilege('service_role',  'public.pull_sync_records(timestamptz,text,text,integer)', 'EXECUTE')
union all
select 'save_sync_snapshot',
  has_function_privilege('public',        'public.save_sync_snapshot(jsonb,bigint,text)', 'EXECUTE'),
  has_function_privilege('anon',          'public.save_sync_snapshot(jsonb,bigint,text)', 'EXECUTE'),
  has_function_privilege('authenticated', 'public.save_sync_snapshot(jsonb,bigint,text)', 'EXECUTE'),
  has_function_privilege('service_role',  'public.save_sync_snapshot(jsonb,bigint,text)', 'EXECUTE')
order by fn;
-- EXPECTED pre-D2: save_sync_snapshot anon_exec = true (measured drift P0001);
-- the other three anon_exec = false; all auth_exec = true (intended grant —
-- if any shows false, the grant lines of that era were never applied either).

select '=== 3b) RAW ACL ENTRIES (§3) — explicit grants vs PUBLIC inheritance ===' as section;

-- D2-REVIEW FIX (22P02): aclexplode().grantee/.grantor are OIDs — they must
-- never be compared to role-name text. PUBLIC is the sentinel OID 0; role
-- names are resolved with pg_get_userbyid().
select p.proname,
       acl.grantee                            as grantee_oid,
       case when acl.grantee = 0::oid then 'PUBLIC'
            else pg_get_userbyid(acl.grantee) end as grantee_role,
       pg_get_userbyid(acl.grantor)           as grantor_role,
       acl.privilege_type,
       case when acl.grantee = 0::oid then 'inherited-via-PUBLIC'
            else 'explicit-grant' end         as grant_kind
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) as acl
where n.nspname = 'public'
  and p.proname in ('get_sync_record_status','apply_sync_mutations',
                    'pull_sync_records','save_sync_snapshot')
order by p.proname, grantee_role;
-- This distinguishes a PUBLIC inheritance from an explicit role grant —
-- the exact root-cause evidence required for the save_sync_snapshot drift.
-- grantor_role also resolves the OID-vs-text class for the grantor column.

select '=== 4) SECURITY/CONFIG SNAPSHOT (§4) ===' as section;

select p.proname,
       pg_get_userbyid(p.proowner) as owner,
       p.prosecdef                 as security_definer,
       p.proconfig                 as config_search_path,
       (select l.lanname from pg_language l where l.oid = p.prolang) as language,
       p.provolatile               as volatility,
       p.proparallel               as parallelism
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('get_sync_record_status','apply_sync_mutations',
                    'pull_sync_records','save_sync_snapshot')
order by p.proname;
-- SECURITY DEFINER functions must have a pinned proconfig (search_path=…).
-- A NULL proconfig on a definer function = finding.

select '=== 5) H7 HELPER EXISTENCE (§5 — full identity if present) ===' as section;

select p.oid,
       p.proname,
       pg_get_userbyid(p.proowner) as owner,
       p.prosecdef,
       p.proconfig,
       p.proacl,
       pg_get_function_identity_arguments(p.oid) as args,
       pg_get_functiondef(p.oid)                 as definition
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('sync_is_canonical_date','sync_payload_violation',
                    'sync_snapshot_violation');
-- EXPECTED pre-D2: 0 rows for all three helpers.
-- If ANY row appears: STOP → "D2 BLOCKED — PRE-EXISTING H7 HELPER DETECTED"
-- and compare the definition column against the repository source.

select '=== 6) H7 DEPENDENCY BASELINE (§6) — apply body reference scan ===' as section;

select p.proname,
       position('sync_payload_violation' in p.prosrc) as refs_h7_violation,
       position('sync_is_canonical_date'  in p.prosrc) as refs_h7_canonical_date,
       case when position('sync_payload_violation' in p.prosrc) > 0
              or position('sync_is_canonical_date'  in p.prosrc) > 0
            then 'H7-DETECTED' else 'PRE-H7' end as verdict
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname = 'apply_sync_mutations';
-- EXPECTED pre-D2: both positions = 0 and verdict = PRE-H7.
-- Note: plpgsql body references are not tracked in pg_depend — the body
-- text IS the authoritative dependency evidence for plpgsql functions.
-- (pg_depend for this oid tracks only language/namespace/owner.)

select '=== 6b) pg_depend baseline (structural, §6) ===' as section;

select d.refclassid::regclass as referenced_object,
       d.classid::regclass    as dependent_object,
       d.deptype
from pg_depend d
join pg_proc p on p.oid = d.objid
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname = 'apply_sync_mutations'
order by d.refclassid::regclass::text, d.deptype;
-- EXPECTED: language (plpgsql) + namespace (public) + owner entries only.
-- Any table dependency here would mean a SQL-standard body (not our case).

select '=== 7) RLS STRUCTURAL SNAPSHOT (§8) ===' as section;

select c.relname,
       c.relrowsecurity        as rls_enabled,
       c.relforcerowsecurity   as rls_forced,
       c.relowner              as table_owner_oid,
       pg_get_userbyid(c.relowner) as table_owner
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname in ('sync_records','sync_operations','sync_baselines','sync_snapshots')
order by c.relname;
-- EXPECTED: rls_enabled = true everywhere; rls_forced = false.

select tablename, policyname, cmd, roles, qual, with_check
from pg_policies
where schemaname = 'public' and tablename like 'sync%'
order by tablename, policyname;
-- EXPECTED: authenticated-scoped policies per the repository SQL files.

select '=== 7b) TABLE GRANTS (§8) ===' as section;

select table_name, grantee, privilege_type
from information_schema.role_table_grants
where table_schema = 'public'
  and table_name in ('sync_records','sync_operations','sync_baselines','sync_snapshots')
order by table_name, grantee, privilege_type;
-- EXPECTED: anon = none; authenticated = only what sync_schema/record_sync
-- files grant (SELECT on sync_records/sync_baselines); service_role = all.

select '=== 8) EXPECTED-vs-ACTUAL AUTO-CHECK (§10 — mechanical rows) ===' as section;

with acl_matrix as (
  select
    'get_sync_record_status' as fn,
    has_function_privilege('anon',          'public.get_sync_record_status()', 'EXECUTE') as anon_exec,
    has_function_privilege('authenticated', 'public.get_sync_record_status()', 'EXECUTE') as auth_exec,
    exists (select 1 from pg_proc p
            join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = 'get_sync_record_status') as deployed
  union all
  select 'apply_sync_mutations',
    has_function_privilege('anon',          'public.apply_sync_mutations(jsonb,text)', 'EXECUTE'),
    has_function_privilege('authenticated', 'public.apply_sync_mutations(jsonb,text)', 'EXECUTE'),
    exists (select 1 from pg_proc p
            join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = 'apply_sync_mutations')
  union all
  select 'pull_sync_records',
    has_function_privilege('anon',          'public.pull_sync_records(timestamptz,text,text,integer)', 'EXECUTE'),
    has_function_privilege('authenticated', 'public.pull_sync_records(timestamptz,text,text,integer)', 'EXECUTE'),
    exists (select 1 from pg_proc p
            join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = 'pull_sync_records')
  union all
  select 'save_sync_snapshot',
    has_function_privilege('anon',          'public.save_sync_snapshot(jsonb,bigint,text)', 'EXECUTE'),
    has_function_privilege('authenticated', 'public.save_sync_snapshot(jsonb,bigint,text)', 'EXECUTE'),
    exists (select 1 from pg_proc p
            join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = 'save_sync_snapshot')
)
select
  m.fn,
  m.deployed,
  m.anon_exec,
  case
    when m.fn = 'save_sync_snapshot' and m.anon_exec then 'DRIFT (matches known finding)'
    when m.anon_exec then 'UNEXPECTED anon EXECUTE'
    else 'ok' end as anon_verdict,
  case when m.auth_exec then 'ok' else 'CHECK: grant may be unapplied' end as auth_verdict
from acl_matrix m
order by m.fn;

select
  (select count(*)
   from pg_proc p
   join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('sync_is_canonical_date','sync_payload_violation',
                       'sync_snapshot_violation')) as helper_count,
  case when (select count(*)
             from pg_proc p
             join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public'
               and p.proname in ('sync_is_canonical_date','sync_payload_violation',
                                 'sync_snapshot_violation')) = 0
       then 'PRE-D2 CONFIRMED (helpers absent)'
       else 'STOP — PRE-EXISTING H7 HELPER DETECTED' end as helper_verdict;

-- INTERPRETATION (§10 expected-vs-actual):
--   deployed = true ×4 ................ all four RPCs installed  [LIVE]
--   anon_exec = false on 3 RPCs ....... matches revoke model      [LIVE]
--   anon_exec = true on save_sync .... the known grant drift      [LIVE]
--   auth_exec = true ×4 ............. intended grants applied     [LIVE]
--   helper_count = 0 ............... pre-D2 confirmed             [LIVE]
-- Manual comparison (bodies/policies/definer): sections 2/4/7 vs repository.

select '=== 9) STRUCTURAL COUNTS (§7 — non-sensitive) ===' as section;

select 'sync_records'    as tbl, count(*) as row_count,
       coalesce(max(version), 0) as max_version,
       count(*) filter (where deleted_at is not null) as tombstone_count
from public.sync_records
union all
select 'sync_operations', count(*), 0, 0 from public.sync_operations
union all
select 'sync_baselines',  count(*), 0, 0 from public.sync_baselines
union all
select 'sync_snapshots',  count(*), 0, 0 from public.sync_snapshots
order by tbl;
-- No payload contents are selected. Counts only (§7).

select '=== 10) TABLE GRANTS — full role coverage (§8 continued) ===' as section;

select grantee, table_name, privilege_type
from information_schema.role_table_grants
where table_schema = 'public'
  and grantee in ('public','anon','authenticated','service_role')
  and table_name in ('profiles','access_requests','sync_snapshots',
                     'sync_records','sync_operations','sync_baselines')
order by table_name, grantee, privilege_type;
-- EXPECTED: anon = none on sync_*; authenticated per repository SQL;
-- service_role = full (bypasses RLS by design).

select '=== SNAPSHOT COMPLETE — save this entire output ===' as section;
