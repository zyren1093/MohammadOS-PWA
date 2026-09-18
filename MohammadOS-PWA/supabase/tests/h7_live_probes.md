# D1.10-H7 / D2 — LIVE PROBES (owner-executed, after patch deploy)

پیش‌نیاز: `post_d2_verify.sql` باید بدون خطا اجرا شده باشد و دو حساب آزمایشی
TEST_A/TEST_B در دسترس باشند. هر `<TOKEN>` فقط access token همان حساب است و
نباید در chat، repository یا log ذخیره شود.

این فایل behavioral evidence برای مرز RPC است. RLS، ACL، `SECURITY DEFINER` و
`search_path` فقط با `live_inspection.sql` و `post_d2_verify.sql` به‌صورت structural
اثبات می‌شوند. خطای 4xx یا SQLSTATE `42501` به‌تنهایی اثبات RLS نیست.

برای هر probe ثبت کن:

- HTTP status و متن خطا/پاسخ
- session (unauthenticated، anonymous، TEST_A یا TEST_B)
- RPC و input خلاصه‌شده
- target fingerprint قبل و بعد: `entity`, `entity_id`, `version`, payload hash,
  `deleted_at`, `updated_at`
- وضعیت `sync_operations`: `op_id`، تعداد و result مربوط
- آیا تغییر persistence رخ داده است یا خیر

نمونهٔ پایه:

```bash
BASE=<project-url>; KEY=<publishable-key>
TOKEN_A=<token-a>; TOKEN_B=<token-b>
```

## N — NEGATIVE / REJECTED

همهٔ موارد زیر باید reject شوند یا در `conflicts` بیایند و نباید رکورد هدف یا
operation ناخواسته بسازند. برای هر مورد fingerprint قبل/بعد گرفته شود.

### Authentication boundary

```text
N1 unauthenticated RPC:
    بدون Authorization، هر پنج RPC محافظت‌شدهٔ sync:
    `get_sync_record_status`, `pull_sync_records`, `seed_sync_records`,
    `apply_sync_mutations`, و `save_sync_snapshot`
    → DENY، SQLSTATE/body ثبت شود.

N2 anonymous RPC:
    با کلید publishable و session anonymous، همان پنج RPC
    → DENY؛ نبود EXECUTE از ACL و رفتار endpoint هر دو ثبت شود.
```

### Payload contract

```text
N3 malformed root:
    body رشته/array به جای آرایهٔ next_mutations
    → invalid_sync_mutations.

N4 malformed mutation:
    missing opId/entity/entityId، operation ناشناخته، payload غیر-object برای upsert
    → conflict reason=invalid_mutation.

N5 non-canonical date:
    dayLogs.date = "2026-9-1" یا عدد 20260901
    → conflict reason=invalid_date.

N6 impossible date:
    dayLogs.date = "2026-02-30"
    → conflict reason=invalid_date.

N7 invalid enum:
    با date معتبر، dayLogs.status = "weird" یا courseSessions.status != "completed"
    → conflict reason=invalid_status.

N8 oversized payload:
    payload JSON بزرگ‌تر از 256 KiB
    → conflict reason=payload_too_large.

N9 oversized batch:
    بیش از 50 mutation در یک RPC
    → too_many_sync_mutations.
```

برای N5 تا N9 تأیید کن `sync_records` مربوط به target هیچ‌کدام از این فیلدها را
تغییر نداده است: version، payload hash، deleted_at، updated_at. count به‌تنهایی
کافی نیست.

## P — POSITIVE / ACCEPTED

```text
P1 dayLogs معتبر:
    date="2026-01-01", entries=[], status="active", year=2026, month=1
    → accepted با version=1 و persistence دقیق.

P2 تاریخ کبیسهٔ canonical:
    date="2028-02-29"
    → ACCEPT.

P3 forward-compatible payload:
    فیلد ناشناختهٔ معمولی در payload
    → ACCEPT؛ validator فقط قراردادهای تعریف‌شده را enforce می‌کند.
```

## A — AUTHORIZATION / TWO-USER MATRIX

RPC API `user_id` نمی‌پذیرد؛ ownership باید از `auth.uid()` سرور مشتق شود. از یک
`entity_id` مشترک آزمایشی استفاده کن تا namespaceها قابل مقایسه باشند:

```text
A1 TEST_A → apply own mutation              ACCEPT
A2 TEST_A → pull                            فقط دادهٔ TEST_A
A3 TEST_B → pull                            دادهٔ TEST_A برنمی‌گردد
A4 TEST_B → apply همان entity/entity_id     فقط namespace TEST_B ایجاد/تغییر می‌کند
A5 TEST_A → apply همان entity/entity_id     فقط namespace TEST_A تغییر می‌کند
A6 TEST_B → pull بعد از A5                  payload/version TEST_B unchanged
A7 TEST_A → pull بعد از A5                  payload/version TEST_A مطابق A5
A8 user_id جعلی در payload/metadata         ownership را تغییر نمی‌دهد
```

برای A3 تا A8 قبل/بعد این fingerprintها را مقایسه کن: `record_id`، version،
payload hash، deleted_at، updated_at و operation result. ماتریس مورد انتظار:

```text
             TEST_A namespace   TEST_B namespace
TEST_A             YES                NO
TEST_B             NO                 YES
```

## C — VERSION / CAS

```text
C1 mutation جدید با baseVersion درست → ACCEPT و version افزایش یابد.
C2 دو mutation روی یک رکورد با baseVersion یکسان → حداکثر یکی ACCEPT؛ دیگری
   sync_conflict با version جاری. این مورد باید با اجرای هم‌زمان واقعی بررسی شود.
```

## R — REPLAY / IDEMPOTENCY

```text
R1 همان user + همان op_id + همان mutation دوباره ارسال شود
   → همان result قبلی، بدون افزایش دوبارهٔ version.

R2 دو request هم‌زمان با همان user + همان op_id اجرا شوند
   → فقط یک logical mutation؛ یک operation authoritative و بدون version bump دوم.

R3 همان user + همان op_id با entity/entity_id/operation/payload/baseVersion متفاوت
   → conflict reason=operation_id_conflict؛ mutation دوم اعمال نشود.
```

`sync_operations` را با `op_id` و result بررسی کن. وجود constraint به‌تنهایی proof
کافی نیست؛ R2 باید اجرای هم‌زمان و state fingerprint را نشان دهد.

## T — TOMBSTONE

```text
T1 delete با baseVersion جاری → accepted و deleted_at ساخته شود.
T2 upsert قدیمی با baseVersion stale → sync_conflict و tombstone احیا نشود.
T3 mutation جدید طبق semantics نسخه‌ای تعریف‌شده → فقط در صورت CAS معتبر پذیرفته شود.
```

## CLEANUP

پس از ذخیرهٔ همهٔ fingerprintها و فقط با دسترسی owner، test records و operationهای
آزمایشی را پاک‌سازی کن. cleanup proof authorization نیست و دادهٔ واقعی نباید لمس
شود. نتیجهٔ cleanup و fingerprint نهایی را ثبت کن.
