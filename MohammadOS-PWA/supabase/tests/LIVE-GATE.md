# D1.10 — LIVE SYNC GATE (PO EXECUTION PACKAGE)

وضعیت فعلی: **SYNC = BLOCKED** تا تکمیل این gate.
دلیل: استقرار RPC/SQL روی پروژهٔ زنده فقط توسط مالک پروژه قابل انجام است.

---

## STEP 1 — Deploy SQL (D2 MINIMAL PATCH — جایگزین اجرای فایل‌های کامل)

> D2 تصمیم: اجرای کامل فایل‌ها ممنوع — فقط پچ حداقلی زیر (بازبینی‌شده، اتمیک).

1. Supabase Dashboard → پروژهٔ `ybymuyiqasqmwhhaypzb` → SQL Editor.
2. **قبل از اجرا (الزامی — rollback baseline)**:
   `supabase/tests/pre_deploy_snapshot.sql` را کامل اجرا و کل خروجی را ذخیره کن
   (bodyهای ۴ RPC + proacl + ماتریس has_function_privilege + pre-existence سه helper).
   بدون این snapshot، بازگردانی دقیق ACL/body ممکن نیست (فقط git-intent در دسترس است).
3. اجرا: `supabase/patches/D2-minimal-production-patch.sql`
   (تک-تراکنش؛ فقط: grant تصحیح ۴ RPC + ۳ helper H7 + جایگزینی `save_sync_snapshot` و
   `apply_sync_mutations`.
   assertهای داخل پچ در صورت نادرستی، کل patch را fail می‌کنند = rollback خودکار).
   `seed_sync_records` در این patch replace نمی‌شود؛ وجود، ACL، `SECURITY DEFINER`،
   `search_path=""` و استفاده‌اش از validator در مرحلهٔ verification مستقل بررسی می‌شود.
4. اجرا: `supabase/record_sync_verify.sql` + `supabase/tests/live_inspection.sql` (read-only).

⚠️ اجرای کامل `schema.sql`/`sync_schema.sql`/`record_sync_schema.sql` فقط پس از تصمیم
بازسازی baseline (OPTION C گزارش D2) — برای این gate ممنوع.

### ROLLBACK (dependency-safe — فقط با STEP 2 snapshot)

1. بدنهٔ ۴ RPC را از snapshot خودشان بازگردانی کن
   (`create or replace function ... as '<captured>' ...`) — اولین قلم، چون
   نسخهٔ بازگشتی به helperهای H7 ارجاع ندارد.
2. ACL ها را از snapshot بخش ۲/۳ بازگردانی کن
   (proacl دقیق — «grant به public» بازسازی دقیق نیست).
3. فقط در صورت اطمینان از اینکه helperها قبل از D2 وجود نداشتند
   (snapshot بخش ۵ = 0 ردیف): `drop function public.sync_snapshot_violation(jsonb);`,
   `drop function public.sync_payload_violation(text,jsonb);` و
   `drop function public.sync_is_canonical_date(text);`
4. بازبینی مجدد: snapshot اجرا کن و با baseline مقایسه کن.

⛔ بدون snapshot بخش ۲، rollback body = UNKNOWN (git فقط intent را دارد).

## STEP 2 — Verify deployment (SQL Editor، خروجی موردانتظار)

```sql
-- expected: 5 rows (همهٔ RPCها)
select p.proname, p.prosecdef as security_definer, p.proconfig
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('get_sync_record_status','pull_sync_records',
                    'seed_sync_records','apply_sync_mutations','save_sync_snapshot');

-- expected: relrowsecurity = true برای هر ۶ جدول فهرست‌شده
select c.relname, c.relrowsecurity
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname in ('profiles','access_requests','sync_snapshots',
                    'sync_records','sync_operations','sync_baselines');

-- expected: حداقل یک policy به ازای هر جدول sync
select tablename, policyname, cmd, roles
from pg_policies where schemaname = 'public' and tablename like 'sync%';
```

از CLI (در صورت نصب): `supabase test db` → فایل `supabase/tests/rls_isolation.test.sql` اجرا می‌شود؛ انتظار: همهٔ assertionها pass.

## STEP 3 — Deploy drift تاییدشده: grant مدل `save_sync_snapshot`

اندازه‌گیری زنده: فراخوانی anon این تابع **وارد بدنهٔ تابع شد** (P0001 not_authenticated)،
در حالی که SQL مخزن `revoke all from public` دارد. رفتار امن است (گیت auth اول تابع)،
ولی drift است. پس از STEP 1 بررسی کن:

```sql
select proacl from pg_proc
where proname = 'save_sync_snapshot' and pronamespace = 'public'::regnamespace;
```

انتظار: `{O}`-شکل با grant فقط به `authenticated` و بدون anon/public.

## STEP 4 — Two test accounts

1. Dashboard → Authentication → Add user → **TEST-A** و **TEST-B** (فقط تست).
2. profایل هر دو `is_active = true` شود (توسط owner در AdminPage یا SQL).
3. ⚠️ هیچ credential ای در chat/repo قرار نگیرد. فقط tokens را در متغیر محلی نگه دار.

## STEP 5 — Authentication and cross-user RPC matrix (فقط test records)

مدل نوشتن Sync عمداً RPC-only است: جدول‌های `sync_*` برای client grant نوشتن ندارند.
بنابراین این gate نباید با REST table DML تلاش کند RLS را ثابت کند. شواهد به دو بخش
تقسیم می‌شود:

* **Structural:** `live_inspection.sql` و `post_d2_verify.sql`، شامل RLS، policy، ACL و
  `SECURITY DEFINER`/`search_path`.
* **Behavioral:** RPCهای واقعی با دو session احراز‌شده و snapshot fingerprint قبل/بعد.

با `TOKEN_A` و `TOKEN_B` این ماتریس را اجرا کن؛ در هر ردیف `record_id`, `version`,
`payload` hash، `deleted_at`, `updated_at` و operation result را قبل/بعد ثبت کن:

```text
unauthenticated/anonymous → هر RPC sync → DENY (SQLSTATE و body ثبت شود)
USER_A → apply_sync_mutations با entity/entity_id خودش → ACCEPT
USER_A → pull_sync_records → فقط دادهٔ USER_A
USER_B → pull_sync_records → USER_A داده‌ای برنمی‌گردد
USER_B → apply_sync_mutations با همان entity/entity_id → فقط namespace USER_B
USER_A → همان entity/entity_id → فقط namespace USER_A تغییر می‌کند
USER_B → pull_sync_records → payload/version USER_B بدون تغییر
USER_A → pull_sync_records → payload/version USER_A مطابق mutation خودش
```

RPC API عمداً `user_id` نمی‌پذیرد؛ تلاش برای قراردادن `user_id` در payload یا metadata
نباید ownership را تغییر دهد. اگر caller به `entity_id` مشترک اشاره کند، نتیجه باید با
`auth.uid()` در namespace همان caller باقی بماند.

## STEP 6 — RPC negative/positive live (پس از STEP 1)

```bash
# negative: unknown entity (انتظار: invalid_mutation در conflicts)
curl -s -X POST "$BASE/rest/v1/rpc/apply_sync_mutations" \
  -H "apikey: $KEY" -H "Authorization: Bearer $TOKEN_A" -H "Content-Type: application/json" \
  -d '{"next_mutations":[{"opId":"t1","entity":"nope","entityId":"x","operation":"upsert","payload":{}}],"device_id":"test"}'

# negative: non-canonical date (انتظار: reason=invalid_date — فقط پس از اعمال H7)
# negative: impossible date 2026-02-30 (انتظار: invalid_date — to_date round-trip)
# negative: dayLogs status enum (انتظار: invalid_status)
#   next_mutations: [{"opId":"t2","entity":"dayLogs","entityId":"2026-01-03","operation":"upsert","payload":{"date":"2026-01-03","status":"weird"}}]
# negative: courseSessions status (انتظار: invalid_status به دلیل status≠completed)
#   next_mutations: [{"opId":"t3","entity":"courseSessions","entityId":"s1","operation":"upsert","payload":{"date":"2026-01-03","status":"partial"}}]
# negative: oversized payload >256KB (انتظار: payload_too_large)
# ordering evidence: یک mutation نامعتبر + یک معتبر در یک batch →
#   نامعتبر فقط در conflicts، معتبر در accepted و نسخه‌اش bump شده (gate قبل از bookkeeping)
# negative: oversized payload (>256KB → payload_too_large)
# negative: non-object payload (انتظار: invalid_mutation)
# replay: همان opId و همان mutation را ۳ بار بفرست (انتظار: یک بار accept، دوبار replay همان result)
# concurrent replay: همان user/opId را هم‌زمان روی دو mutation متفاوت بفرست؛ حداکثر یک
# mutation باید اثر بگذارد و برای mutation متفاوت `operation_id_conflict` برگردد.
# CAS: دو بار با baseVersion یکسان (انتظار: دومی sync_conflict)
# تمام نتایج با fingerprint هدف بررسی شوند؛ count به‌تنهایی کافی نیست.
```

## STEP 7 — Cleanup

فقط رکوردهای test (device=`test` یا prefix اختصاصی test) حذف شوند. دادهٔ واقعی لمس نشود.
Cleanup با owner-run SQL و پس از ثبت fingerprintها انجام شود؛ cleanup بخشی از اثبات
authorization نیست.

---

## معیار بازگشت به agent

بعد از STEP 1-7 فقط گزارش بده: «deployment completed + test accounts ready + خروجی ماتریس‌ها».
سپس agent: RPC inventory را دوباره اجرا می‌کند (انتظار ۸/۸)، pgTAP نتیجه را می‌خواند،
cross-user را verdict می‌کند و در صورت سبز بودن همه، SYNC READY اعلام می‌شود.
