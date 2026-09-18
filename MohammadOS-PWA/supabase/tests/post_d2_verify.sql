-- ============================================================
-- D1.10-D2 — POST-DEPLOY READ-ONLY VERIFICATION
-- Run in SQL Editor AFTER executing D2-minimal-production-patch.sql.
-- Every grid below must match the stated EXPECTED value.
-- Any mismatch = D2 ACL/contract gate FAIL → STOP, report.
-- ============================================================

select '=== 5.1) four RPCs: identity must be unchanged ===' as section;

select p.proname,
       p.oid,
       pg_get_userbyid(p.proowner)               as owner,
       pg_get_function_identity_arguments(p.oid) as identity_args,
       pg_get_function_result(p.oid)             as result_type,
       p.prosecdef                               as security_definer,
       p.provolatile                             as volatility,
       p.proparallel                             as parallelism
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('get_sync_record_status','apply_sync_mutations',
                    'pull_sync_records','save_sync_snapshot')
order by p.proname;
-- EXPECTED: 4 rows; identity_args/result exactly as pre-deploy snapshot;
-- security_definer = true on all four (apply must NOT have lost it).

select '=== 5.2) H7 helpers exist EXACTLY ONCE each (no duplicate overload) ===' as section;

select p.proname,
       pg_get_function_identity_arguments(p.oid) as identity_args,
       count(*) over (partition by p.proname)     as overload_count
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('sync_is_canonical_date','sync_payload_violation',
                    'sync_snapshot_violation')
order by p.proname;
-- EXPECTED: 3 rows, overload_count = 1 on all three.

select '=== 5.3) installed apply body references H7 payload helper (H7-DETECTED) ===' as section;

select p.proname,
       position('sync_payload_violation' in p.prosrc) as refs_h7_violation,
       case when position('sync_payload_violation' in p.prosrc) > 0
            then 'H7-DETECTED' else 'H7-MISSING — FAIL' end as verdict
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname = 'apply_sync_mutations';
-- EXPECTED: verdict = H7-DETECTED.

select '=== 5.3b) installed snapshot body uses the shared validator ===' as section;

select p.proname,
       position('sync_snapshot_violation' in p.prosrc) as refs_snapshot_validator,
       case when position('sync_snapshot_violation' in p.prosrc) > 0
            then 'VALIDATED' else 'VALIDATOR MISSING — FAIL' end as verdict
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname = 'save_sync_snapshot';
-- EXPECTED: verdict = VALIDATED and section 5.4 reports search_path=pinned.

select '=== 5.4) security-definer contract preserved ===' as section;

select p.proname,
       p.prosecdef                                        as security_definer,
       p.proconfig                                        as config,
       case when p.proconfig is null or not exists (
              select 1 from unnest(p.proconfig) cfg where cfg = 'search_path=""')
            then 'FINDING: search_path is not exactly empty'
            else 'exact-empty' end                   as search_path_state,
       pg_get_userbyid(p.proowner)                        as owner
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('apply_sync_mutations','pull_sync_records','seed_sync_records',
                    'save_sync_snapshot','get_sync_record_status')
order by p.proname;
-- EXPECTED: definer fns = exact-empty; helpers (sync_*) must NOT appear as
-- security definer (invoker by design).

select '=== 5.5) ACL after D2 — PUBLIC/anon=false, authenticated=true ×5 ===' as section;

with matrix as (
  select
    'get_sync_record_status' as fn,
    has_function_privilege('public',        'public.get_sync_record_status()', 'EXECUTE') as public_exec,
    has_function_privilege('anon',          'public.get_sync_record_status()', 'EXECUTE') as anon_exec,
    has_function_privilege('authenticated', 'public.get_sync_record_status()', 'EXECUTE') as auth_exec
  union all
  select 'apply_sync_mutations',
    has_function_privilege('public',        'public.apply_sync_mutations(jsonb,text)', 'EXECUTE'),
    has_function_privilege('anon',          'public.apply_sync_mutations(jsonb,text)', 'EXECUTE'),
    has_function_privilege('authenticated', 'public.apply_sync_mutations(jsonb,text)', 'EXECUTE')
  union all
  select 'pull_sync_records',
    has_function_privilege('public',        'public.pull_sync_records(timestamptz,text,text,integer)', 'EXECUTE'),
    has_function_privilege('anon',          'public.pull_sync_records(timestamptz,text,text,integer)', 'EXECUTE'),
    has_function_privilege('authenticated', 'public.pull_sync_records(timestamptz,text,text,integer)', 'EXECUTE')
  union all
  select 'save_sync_snapshot',
    has_function_privilege('public',        'public.save_sync_snapshot(jsonb,bigint,text)', 'EXECUTE'),
    has_function_privilege('anon',          'public.save_sync_snapshot(jsonb,bigint,text)', 'EXECUTE'),
    has_function_privilege('authenticated', 'public.save_sync_snapshot(jsonb,bigint,text)', 'EXECUTE')
  union all
  select 'seed_sync_records',
    has_function_privilege('public',        'public.seed_sync_records(jsonb,text)', 'EXECUTE'),
    has_function_privilege('anon',          'public.seed_sync_records(jsonb,text)', 'EXECUTE'),
    has_function_privilege('authenticated', 'public.seed_sync_records(jsonb,text)', 'EXECUTE')
)
select fn, public_exec, anon_exec, auth_exec,
       case when public_exec = false and anon_exec = false and auth_exec = true
            then 'PASS' else 'FAIL' end as d2_acl_verdict
from matrix
order by fn;
-- EXPECTED: d2_acl_verdict = PASS on all five rows.
-- CRITICAL: save_sync_snapshot anon_exec MUST now be false (drift fixed).

select '=== 5.6) raw ACL entries (PUBLIC via 0::oid sentinel) ===' as section;

select p.proname,
       case when acl.grantee = 0::oid then 'PUBLIC'
            else pg_get_userbyid(acl.grantee) end as grantee_role,
       acl.privilege_type
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) as acl
where n.nspname = 'public'
  and p.proname in ('apply_sync_mutations','save_sync_snapshot',
                    'pull_sync_records','get_sync_record_status')
order by p.proname, grantee_role;
-- EXPECTED: authenticated EXECUTE entries; NO anon/PUBLIC EXECUTE entries.

select '=== 5.7) internal H7 helper ACLs ===' as section;

select *
from (
  select 'sync_is_canonical_date' as fn,
    has_function_privilege('public', 'public.sync_is_canonical_date(text)', 'EXECUTE') as public_exec,
    has_function_privilege('anon', 'public.sync_is_canonical_date(text)', 'EXECUTE') as anon_exec,
    has_function_privilege('authenticated', 'public.sync_is_canonical_date(text)', 'EXECUTE') as auth_exec
  union all
  select 'sync_payload_violation',
    has_function_privilege('public', 'public.sync_payload_violation(text,jsonb)', 'EXECUTE'),
    has_function_privilege('anon', 'public.sync_payload_violation(text,jsonb)', 'EXECUTE'),
    has_function_privilege('authenticated', 'public.sync_payload_violation(text,jsonb)', 'EXECUTE')
  union all
  select 'sync_snapshot_violation',
    has_function_privilege('public', 'public.sync_snapshot_violation(jsonb)', 'EXECUTE'),
    has_function_privilege('anon', 'public.sync_snapshot_violation(jsonb)', 'EXECUTE'),
    has_function_privilege('authenticated', 'public.sync_snapshot_violation(jsonb)', 'EXECUTE')
) helpers
order by fn;
-- EXPECTED: all three helpers have public_exec=false, anon_exec=false,
-- authenticated_exec=false (helpers are internal implementation details).

select '=== 6) scope-drift: full public function inventory (compare with pre-snapshot) ===' as section;

select p.proname,
       pg_get_function_identity_arguments(p.oid) as args
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
order by p.proname;
-- EXPECTED: the documented set only — no unexpected additions.
