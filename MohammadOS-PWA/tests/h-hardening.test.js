// D1.10-H — hardening contract tests (H1/H2/H3/H4/H5/H14).
//
// H1: legacy rows are untrusted — prepareLegacyRecords normalizes what the
//     contract can accept and skips what it cannot; nothing raw persists.
// H2: hierarchy invariant is "finite integers, month 1..12" — NaN/garbage is
//     repaired like a missing value, never left invisible in the index.
// H3: dayLogs.status and courseSessions.status are closed enums.
// H4: external URLs are http/https allow-listed after canonical parsing.
// H5: nested structures are bounded (documented caps).
// H14: canonical data survives the export→import round trip unchanged.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assertOptionalSafeExternalUrl, isSafeExternalUrl } from "../src/utils/urlSecurity.js";
import {
  validateImportPayload,
  validateLegacyRecords,
  prepareLegacyRecords,
} from "../src/domain/validation/importValidator.js";
import { getHierarchyFields } from "../src/utils/date.js";

const HIER = { getHierarchyFields };

// ── H4: URL scheme allow-list (OWASP: canonicalize → allowlist http/https) ──

test("isSafeExternalUrl accepts http/https in any case", () => {
  assert.equal(isSafeExternalUrl("https://example.com"), true);
  assert.equal(isSafeExternalUrl("http://example.com/path?q=1"), true);
  assert.equal(isSafeExternalUrl("HTTPS://EXAMPLE.COM"), true);
});

test("isSafeExternalUrl rejects script/data/other schemes and tricks", () => {
  for (const bad of [
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "java\tscript:alert(1)",            // WHATWG parser strips the tab → javascript:
    " javascript:alert(1)",             // leading whitespace
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "about:blank",
    "blob:https://example.com/uuid",
    "//example.com",                    // protocol-relative: cannot verify scheme
    "mailto:test@example.com",
    "tel:+98912",
    "2026-09-12",
    "",
    "   ",
    null,
    undefined,
    123,
  ]) {
    assert.equal(isSafeExternalUrl(bad), false, JSON.stringify(bad) + " must be rejected");
  }
});

test("normal mutation URL guard accepts empty optional links and rejects unsafe schemes", () => {
  assert.doesNotThrow(() => assertOptionalSafeExternalUrl("", "course.link"));
  assert.doesNotThrow(() => assertOptionalSafeExternalUrl("https://example.com", "course.link"));
  assert.throws(() => assertOptionalSafeExternalUrl("javascript:alert(1)", "course.link"), /course\.link/);
});

// ── H4 at the import boundary: courses.link / gates.evidenceLink ──

test("import rejects unsafe course links and evidence links", () => {
  assert.throws(
    () => validateImportPayload({ courses: [{ id: "c1", name: "دوره", link: "javascript:alert(1)" }] }),
    /field=link/
  );
  assert.throws(
    () => validateImportPayload({ gates: [{ id: "g1", title: "g", evidenceLink: "data:text/html,x" }] }),
    /field=evidenceLink/
  );
  assert.doesNotThrow(() =>
    validateImportPayload({
      courses: [{ id: "c1", name: "دوره", link: "https://example.com" }],
      gates: [{ id: "g1", title: "g", evidenceLink: null }],
    })
  );
});

// ── H3: closed enums ──

test("dayLogs.status accepts only active/frozen (null stays repairable)", () => {
  for (const status of ["active", "frozen"]) {
    assert.doesNotThrow(() => validateImportPayload({ dayLogs: [{ date: "2026-09-12", entries: [], status }] }));
  }
  assert.doesNotThrow(() => validateImportPayload({ dayLogs: [{ date: "2026-09-12", entries: [], status: null }] }));
  assert.throws(
    () => validateImportPayload({ dayLogs: [{ date: "2026-09-12", entries: [], status: "garbage" }] }),
    /field=status/
  );
});

test("courseSessions.status is the closed 'completed' contract", () => {
  assert.doesNotThrow(() =>
    validateImportPayload({ courseSessions: [{ id: "s1", courseId: "c", status: "completed", date: "2026-09-12", createdAt: "2026-09-12T10:00:00.000Z" }] })
  );
  for (const status of ["done", "planned", "COMPLETED", null, 1]) {
    assert.throws(
      () => validateImportPayload({ courseSessions: [{ id: "s1", courseId: "c", status, date: "2026-09-12", createdAt: "x" }] }),
      /field=status/
    );
  }
});

// ── H5: bounded structures ──

test("nested import structures are bounded at the documented caps", () => {
  const entry = (i) => ({ id: "e" + i, title: "t" });
  assert.doesNotThrow(() =>
    validateImportPayload({ dayLogs: [{ date: "2026-09-12", entries: Array.from({ length: 500 }, (_, i) => entry(i)) }] })
  );
  assert.throws(
    () => validateImportPayload({ dayLogs: [{ date: "2026-09-12", entries: Array.from({ length: 501 }, (_, i) => entry(i)) }] }),
    /field=entries/
  );
  assert.throws(
    () => validateImportPayload({ gates: [{ id: "g1", title: "g", criteria: Array.from({ length: 201 }, () => ({ id: "c", text: "x" })) }] }),
    /field=criteria/
  );
  assert.throws(
    () => validateImportPayload({ dayLogs: [{ date: "2026-09-12", entries: [], journalNote: "x".repeat(20001) }] }),
    /field=journalNote/
  );
  assert.doesNotThrow(() =>
    validateImportPayload({ dayLogs: [{ date: "2026-09-12", entries: [], journalNote: "x".repeat(20000) }] })
  );
});

test("numeric indexed fields reject NaN, fractions, and out-of-range values", () => {
  for (const fieldValue of [NaN, Infinity, 2026.5]) {
    assert.throws(
      () => validateImportPayload({ dayLogs: [{ date: "2026-09-12", entries: [], year: fieldValue }] }),
      /field=year/
    );
  }
  assert.throws(
    () => validateImportPayload({ dayLogs: [{ date: "2026-09-12", entries: [], month: 13 }] }),
    /field=month/
  );
  assert.throws(
    () => validateImportPayload({ courseSessions: [{ id: "s1", courseId: "c", status: "completed", date: "2026-09-12", createdAt: "x", episodeNumber: 1.5 }] }),
    /field=episodeNumber/
  );
});

test("deep or oversized JSON-compatible values are rejected", () => {
  let deep = "leaf";
  for (let i = 0; i < 10; i += 1) deep = { nested: deep };
  assert.throws(
    () => validateImportPayload({ drafts: [{ key: "draft-1", course: deep }] }),
    /nested structure too deep/
  );
  assert.throws(
    () => validateImportPayload({ drafts: [{ key: "draft-1", course: { note: "x".repeat(20001) } }] }),
    /value too long/
  );
  assert.throws(
    () => validateImportPayload({ drafts: [{ key: "draft-1", blocks: Array.from({ length: 10001 }, () => ({})) }] }),
    /nested array too large/
  );
});

// ── H1: legacy pipeline — normalize what the contract accepts, skip the rest ──

test("legacy dayLogs: lenient dates canonicalize, garbage skips, NaN hierarchy re-derives", () => {
  const legacy = [
    { date: "2026-9-12", entries: [{ id: "e1" }] },                 // lenient → canonical
    { date: "garbage", entries: [] },                               // unparseable → skipped
    { date: "2026-09-14", entries: [], year: NaN, month: NaN },     // NaN → re-derived
    { date: "2026-09-15", entries: [], year: 2019, month: 3 },      // wrong → re-derived
  ];
  const { prepared, skipped } = prepareLegacyRecords("dayLogs", legacy, HIER);
  assert.equal(skipped, 1, "unparseable date must be skipped");
  assert.deepEqual(prepared.map((r) => r.date), ["2026-09-12", "2026-09-14", "2026-09-15"]);
  assert.deepEqual(prepared.map((r) => r.year), [2026, 2026, 2026]);
  assert.deepEqual(prepared.map((r) => r.month), [9, 9, 9]);

  const { valid, invalid } = validateLegacyRecords("dayLogs", prepared);
  assert.equal(invalid.length, 0, "normalized legacy rows must satisfy the canonical contract");
  assert.equal(valid.length, 3);
});

test("legacy habits: recurrence/domain normalized, unparseable dates skipped", () => {
  const legacy = [
    { id: "h1", name: "مطالعه", date: "2026-9-10" },                     // no recurrence → daily
    { id: "h2", name: "ورزش", recurrence: "daily" },                     // broken shape → repaired
    { id: "h3", name: "قبلی", date: "not-a-date" },                      // → skipped
    { id: "h4", name: "بدون تاریخ" },                                    // date optional → kept
  ];
  const { prepared, skipped } = prepareLegacyRecords("habits", legacy, HIER);
  assert.equal(skipped, 1, "unparseable habit date must be skipped");
  // h1 (date canonicalized), h2 (recurrence repaired), h4 (no date — the
  // habit contract leaves date optional, recurrence defaults to daily).
  assert.equal(prepared.length, 3);
  assert.deepEqual(prepared.map((r) => r.recurrence.type), ["daily", "daily", "daily"]);
  assert.equal(prepared[0].date, "2026-09-10");
  const { invalid } = validateLegacyRecords("habits", prepared);
  assert.equal(invalid.length, 0);
});

test("legacy validation rejects rows the import contract rejects (garbage status, bad IDs)", () => {
  const { prepared } = prepareLegacyRecords("dayLogs", [
    { date: "2026-09-12", entries: [], status: "weird" },
    { date: "2026-09-13", entries: [] },
  ], HIER);
  const { valid, invalid } = validateLegacyRecords("dayLogs", prepared);
  assert.equal(valid.length, 1);
  assert.equal(invalid.length, 1);
});

// ── D2 source-contract: the production patch artifact itself must carry the
// full H7 contract. If the patch were ever regenerated without the gate,
// this test fails BEFORE the artifact reaches production (M8 artifact-level
// kill). Source-contract test by design — the SQL body executes only live.
test("D2 minimal patch artifact carries the complete H7 contract", () => {
  const patch = readFileSync(
    new URL("../supabase/patches/D2-minimal-production-patch.sql", import.meta.url),
    "utf8"
  );
  assert.match(patch, /sync_payload_violation/, "patch must install the H7 payload contract");
  assert.match(patch, /payload_too_large/, "patch must enforce the payload size cap");
  assert.match(patch, /sync_is_canonical_date/, "patch must enforce canonical civil dates");
  assert.match(patch, /invalid_status/, "patch must enforce the dayLogs status enum");
  assert.match(
    patch,
    /revoke all on function public\.save_sync_snapshot\(jsonb, bigint, text\) from public;/,
    "patch must fix the save_sync_snapshot anon-EXECUTE drift"
  );
  assert.match(
    patch,
    /grant execute on function public\.apply_sync_mutations\(jsonb, text\) to authenticated;/,
    "patch must certify authenticated EXECUTE"
  );
  assert.match(patch, /begin;[\s\S]*commit;/, "patch must be transactional");
  assert.doesNotMatch(patch, /drop table|truncate|delete from/i,
    "patch must contain no destructive statements");
  // D2-FIX guard (live 42703): no bare catalog-column references in the
  // DO-block assertions — prosrc etc. are only valid inside a subquery.
  assert.doesNotMatch(patch, /if\s+position\(/,
    "assertion conditions must be query-scoped (a bare `if position(... in prosrc)` aborts the transaction)");
});

// ── D2 static guard: the live-snapshot artifact must stay psql-free,
// SELECT-only, and OID-semantic-correct. The v1 file aborted live with
// 22P02 (invalid input syntax for type oid: "PUBLIC") because
// aclexplode().grantee was compared to role-name text — this guard makes
// that regression class fail locally before the file ever ships.
test("pre-deploy snapshot artifact: SELECT-only, psql-free, OID-correct ACL semantics", () => {
  const snap = readFileSync(
    new URL("../supabase/tests/pre_deploy_snapshot.sql", import.meta.url),
    "utf8"
  );

  // 1 — statement-level scan: strip -- comments line-by-line (string
  // literals in this file contain no '--' sequences).
  const codeLines = snap.split("\n").map((line) => {
    const idx = line.indexOf("--");
    return idx >= 0 ? line.slice(0, idx) : line;
  });
  const code = codeLines.join("\n");

  // 2 — psql meta-commands are not SQL: Supabase SQL Editor rejects them.
  assert.doesNotMatch(code, /\\echo/, "no psql meta-commands allowed");

  // 3 — the entire file must be SELECT-only (read-only contract).
  assert.doesNotMatch(code, /^\s*(insert|update|delete|create|alter|drop|grant|revoke|truncate|begin|commit)\b/im,
    "snapshot must contain only SELECT statements");

  // 4 — THE OID/TEXT REGRESSION: aclexplode().grantee/.grantor are OIDs.
  // Comparing them to role-name text raises 22P02 at runtime (measured live).
  assert.doesNotMatch(code, /grantee\s*=\s*'/, "grantee must never be compared to text — use grantee = 0::oid for PUBLIC and pg_get_userbyid() for names");
  assert.doesNotMatch(code, /grantor\s*=\s*'/, "grantor must never be compared to text");

  // 5 — the corrected OID semantics must be present.
  assert.match(code, /acl\.grantee = 0::oid/, "PUBLIC must be detected via the sentinel OID 0");
  assert.match(code, /pg_get_userbyid\(acl\.grantee\)/, "role names must be rendered via pg_get_userbyid()");

  // 6 — structural sanity: balanced parens, balanced quotes, all sections.
  let depth = 0, minDepth = 0, inStr = false;
  for (const ch of code) {
    if (ch === "'" ) inStr = !inStr;
    else if (!inStr) {
      if (ch === "(") depth += 1;
      if (ch === ")") depth -= 1;
      if (depth < minDepth) minDepth = depth;
    }
  }
  assert.equal(inStr, false, "unterminated string literal");
  assert.equal(depth, 0, "unbalanced parentheses");
  assert.equal(minDepth, 0, "parenthesis underflow");

  for (const required of [
    "FUNCTION IDENTITY",
    "EXACT FUNCTION BODIES",
    "ACL MATRIX",
    "RAW ACL ENTRIES",
    "SECURITY/CONFIG SNAPSHOT",
    "H7 HELPER EXISTENCE",
    "H7 DEPENDENCY BASELINE",
    "RLS STRUCTURAL SNAPSHOT",
    "EXPECTED-vs-ACTUAL AUTO-CHECK",
    "STRUCTURAL COUNTS",
  ]) {
    assert.ok(snap.includes(required), `missing snapshot section: ${required}`);
  }

  // 7 — DO-block regression guard (live 42703): catalog columns (prosrc
  // and friends) must never appear as bare identifiers in an IF condition
  // — only inside a (select ...) subquery. A bare reference aborts the
  // whole patch transaction at runtime.
  assert.doesNotMatch(code, /if\s+position\(/, "catalog columns must stay query-scoped: no `if position(...)` in DO blocks");
  assert.doesNotMatch(code, /if\s+(position|prosrc|proname|proconfig)\b(?!.*select)/,
    "no bare catalog-column references in PL/pgSQL conditions");

  // 8 — no credentials/secrets may live in a snapshot artifact.
  assert.doesNotMatch(snap, /sb_secret_|service_role key|eyJ[A-Za-z0-9_-]{10,}/, "no secrets in snapshot artifacts");
});

// ── H14: canonical export→import round trip preserves data verbatim ──

test("canonical payload survives the import contract unchanged (round-trip contract)", () => {
  const canonical = {
    habits: [{ id: "h1", name: "مطالعه", date: "2026-09-12", recurrence: { type: "daily" }, lastEmaDate: null, createdAt: "2026-09-12T10:00:00.000Z", updatedAt: "2026-09-12T10:00:00.000Z" }],
    dayLogs: [{ date: "2026-09-12", entries: [], status: "active", year: 2026, month: 9 }],
    courses: [{ id: "c1", name: "دوره", link: "https://example.com", createdAt: "2026-09-12T10:00:00.000Z" }],
    courseSessions: [{ id: "s1", courseId: "c1", status: "completed", date: "2026-09-12", createdAt: "2026-09-12T10:00:00.000Z" }],
    gates: [{ id: "g1", title: "دروازه", deadline: "2026-10-01", criteria: [] }],
    schedules: [{ id: "sc1", dayOfWeek: "saturday", schedule: [], scheduleMode: "weekly_template", dateKey: null }],
    lifeWheelScores: [{ id: "w1", periodKey: "2026-W37", scores: { career: 5 }, startDate: "2026-09-05", endDate: "2026-09-11", year: 2026, month: 9, week: 37 }],
    fixedEvents: [{ id: "f1", dayOfWeek: "saturday", title: "ثابت", startTime: "09:00", endTime: "10:00" }],
    activeTimer: [],
    drafts: [],
  };
  const validated = validateImportPayload(structuredClone(canonical));
  assert.deepEqual(validated, canonical, "validation must not mutate canonical data");
});

// ── H2 (library-level): the repair semantics live in prepareLegacyRecords +
// lazyMigrate; the NaN case is covered above. The lazyMigrateDayLog
// behavioral probe (real repository, NaN seeded) runs in the H sync-fixture
// suite — see tests/sync-foundations.test.js.
test("hierarchy helper distinguishes missing vs invalid", () => {
  const h = getHierarchyFields("2026-02-30"); // impossible date
  assert.equal(Number.isNaN(h.year), true);
});

// ── D2/H7.2: server contract regression guards ──

test("D2/H7.2 SQL contract hardens snapshot, seed, and replay boundaries", () => {
  const syncSchema = readFileSync(
    new URL("../supabase/sync_schema.sql", import.meta.url),
    "utf8"
  );
  const recordSchema = readFileSync(
    new URL("../supabase/record_sync_schema.sql", import.meta.url),
    "utf8"
  );
  const patch = readFileSync(
    new URL("../supabase/patches/D2-minimal-production-patch.sql", import.meta.url),
    "utf8"
  );
  const combinedSchema = `${syncSchema}\n${recordSchema}`;

  assert.match(syncSchema, /save_sync_snapshot[\s\S]*set search_path = ''/i,
    "snapshot SECURITY DEFINER must use an empty search_path");
  assert.match(syncSchema, /public\.sync_snapshots/g,
    "snapshot function must use schema-qualified table references");
  assert.match(syncSchema, /sync_snapshot_violation/,
    "snapshot writes must use the shared server validator");
  assert.match(syncSchema, /5 \* 1024 \* 1024/,
    "snapshot size must use the existing 5 MiB project limit");

  assert.match(combinedSchema, /courseSessions[\s\S]*completed/,
    "courseSessions must enforce the repository's completed status contract");
  assert.match(combinedSchema, /seed_sync_records[\s\S]*sync_payload_violation/,
    "baseline seeding must use the same entity validator as mutations");
  assert.match(recordSchema, /pg_advisory_xact_lock/,
    "operation replay must serialize by user and operation id");
  assert.match(recordSchema, /pg_advisory_xact_lock\([\s\S]*hashtextextended\(\s*current_user_id::text,\s*0\s*\)/,
    "CAS must serialize all mutations for an owner, including concurrent first writes");
  assert.match(recordSchema, /operation_id_conflict/,
    "reusing an operation id for a different mutation must be rejected");

  assert.match(patch, /sync_snapshot_violation/,
    "the deploy patch must install the snapshot validator");
  assert.match(patch, /save_sync_snapshot[\s\S]*set search_path = ''/i,
    "the deploy patch must replace the weak snapshot SECURITY DEFINER body");
  assert.match(patch, /pg_advisory_xact_lock/,
    "the deploy patch must carry the replay serialization fix");
  assert.match(patch, /pg_advisory_xact_lock\([\s\S]*hashtextextended\(\s*current_user_id::text,\s*0\s*\)/,
    "the deploy patch must serialize owner CAS, including concurrent first writes");
});

test("D2/H7.2 isolation artifacts use the RPC boundary, not direct sync-table writes", () => {
  const rls = readFileSync(
    new URL("../supabase/tests/rls_isolation.test.sql", import.meta.url),
    "utf8"
  );
  const gate = readFileSync(
    new URL("../supabase/tests/LIVE-GATE.md", import.meta.url),
    "utf8"
  );
  const probes = readFileSync(
    new URL("../supabase/tests/h7_live_probes.md", import.meta.url),
    "utf8"
  );

  assert.match(rls, /no_plan\(\)/,
    "dynamic pgTAP coverage must not retain a false fixed plan");
  assert.doesNotMatch(rls, /(?:insert|update|delete)\s+into\s+public\.sync_records/i,
    "RLS tests must not bypass the RPC-only write boundary");
  assert.doesNotMatch(rls, /assert\.fail\s*\(/,
    "RLS tests must use valid pgTAP assertions");
  assert.match(rls, /apply_sync_mutations|pull_sync_records/,
    "RLS tests must exercise the actual RPC boundary");
  assert.doesNotMatch(gate, /POST .*rest\/v1\/sync_records|PATCH .*rest\/v1\/sync_records|DELETE .*rest\/v1\/sync_records/i,
    "live gate must not expect forbidden direct table writes");
  assert.match(probes, /unauthenticated|anonymous/i,
    "H7 probes must include authentication-boundary coverage");
  assert.match(probes, /operation_id_conflict|different mutation|concurrent replay/i,
    "H7 probes must cover operation identity and replay integrity");
});

test("D2/H7.3 static guards cover snapshot exactness, safe numeric validation, and concurrent CAS/replay edges", () => {
  const syncSchema = readFileSync(
    new URL("../supabase/sync_schema.sql", import.meta.url),
    "utf8"
  );
  const recordSchema = readFileSync(
    new URL("../supabase/record_sync_schema.sql", import.meta.url),
    "utf8"
  );
  const patch = readFileSync(
    new URL("../supabase/patches/D2-minimal-production-patch.sql", import.meta.url),
    "utf8"
  );
  const rls = readFileSync(
    new URL("../supabase/tests/rls_isolation.test.sql", import.meta.url),
    "utf8"
  );
  const postVerify = readFileSync(
    new URL("../supabase/tests/post_d2_verify.sql", import.meta.url),
    "utf8"
  );

  for (const source of [syncSchema, patch]) {
    assert.match(source, /not \(table_name = any\(required_tables\)\)/,
      "snapshot validation must reject unknown top-level table collections");
    assert.match(source, /jsonb_typeof\(payload_value->'year'\) is distinct from 'number'/,
      "year validation must reject non-numeric JSON types instead of silently skipping them");
    assert.match(source, /payload_value->>'year' !~ '\^\[0-9\]\{4\}\$'/,
      "year validation must reject unsafe or non-canonical numeric text before comparison");
    assert.match(source, /payload_value->>'month' !~ '\^\[0-9\]\{1,2\}\$'/,
      "month validation must guard casts with a bounded integer shape");
    assert.match(source, /on conflict \(user_id\) do nothing/i,
      "first snapshot creation must not overwrite a concurrent creator");
    assert.match(source, /if saved_snapshot\.user_id is null then[\s\S]*raise exception 'sync_conflict'/i,
      "a concurrent first snapshot must become an explicit CAS conflict");
  }

  assert.doesNotMatch(syncSchema, /on conflict \(user_id\) do update/i,
    "snapshot creation must not use an unconditional first-write upsert");
  assert.doesNotMatch(patch, /on conflict \(user_id\) do update/i,
    "the deploy patch must carry the race-safe snapshot write");
  assert.match(recordSchema, /if not \(stored_operation \? 'fingerprint'\)[\s\S]*operation_id_conflict/i,
    "legacy operation rows without fingerprints must fail closed");
  assert.match(patch, /if not \(stored_operation \? 'fingerprint'\)[\s\S]*operation_id_conflict/i,
    "the deploy patch must fail closed for legacy operation rows");
  assert.match(recordSchema, /operation_name is null\s+or operation_name not in/i,
    "missing operation must be rejected explicitly despite SQL three-valued logic");
  assert.match(patch, /operation_name is null\s+or operation_name not in/i,
    "the deploy patch must reject a missing operation explicitly");
  assert.match(rls, /cfg = 'search_path=""'/,
    "pgTAP must require the exact empty search_path pin");
  assert.match(postVerify, /cfg = 'search_path=""'/,
    "post-deploy verification must distinguish exact empty search_path from any pin");
});
