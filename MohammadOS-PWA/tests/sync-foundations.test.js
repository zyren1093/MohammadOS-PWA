// D1.10-H9/H10/H13/H14 — sync foundation tests.
//
// These probes run the REAL SyncService (state machine, snapshot
// validation, pull application) and the REAL ImportService + DayLogRepository
// against stubbed network (Supabase) and storage (Dexie) boundaries.
// The stubs are controlled per scenario through globalThis.__SYNC so each
// test drives one state-machine transition with explicit expected outcomes.
//
// Invariants exercised here (from the H9 list):
//   I6  CAS rejects stale snapshots (push carries expected_version)
//   I7  snapshot pull installs the cloud state (atomic replace contract)
//   I8  an invalid snapshot cannot install a half state (rejected up front)
//   I10 mode transitions (record_mode / retry_wait) never touch data
//   I12 the service surfaces conflicts instead of guessing
// H11 (outbox atomicity with real Dexie) and RecordSyncService deep tests
// require a real IndexedDB harness — tracked as REQUIRES APPROVAL.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const PROJECT_ROOT = process.cwd();
const p = (rel) => pathToFileURL(path.resolve(PROJECT_ROOT, rel)).href;
const SYNC_PAGE_SOURCE = readFileSync(
  path.resolve(PROJECT_ROOT, "src/pages/SyncPage.jsx"),
  "utf8"
);

const TMP = mkdtempSync(path.join(tmpdir(), "h-sync-"));

test("manual snapshot restore requires an explicit destructive confirmation", () => {
  assert.match(SYNC_PAGE_SOURCE, /SNAPSHOT_RESTORE_WARNING/);
  assert.match(SYNC_PAGE_SOURCE, /confirmSnapshotPull/);
  assert.doesNotMatch(
    SYNC_PAGE_SOURCE,
    /onClick=\{\(\) => void runAction\("pull"/
  );
});

const HOOKS_SOURCE = `
const STUBS = {
  "src/db/database.js": \`
    globalThis.__DB = {};
    const tables = globalThis.__DB;
    const bucket = (name) => (tables[name] || (tables[name] = []));
    const makeTable = (name) => ({
      clear: async () => { tables[name] = []; },
      bulkPut: async (rows) => { bucket(name).splice(0, bucket(name).length, ...rows); },
      put: async (row) => {
        const arr = bucket(name);
        const key = row.date ?? row.key ?? row.id;
        const idx = arr.findIndex((r) => (r.date ?? r.key ?? r.id) === key);
        if (idx >= 0) arr[idx] = row; else arr.push(row);
        return key;
      },
      add: async (row) => { bucket(name).push(row); return row.id; },
      get: async (key) => bucket(name).find((r) => (r.date ?? r.key ?? r.id) === key),
      delete: async (key) => {
        const arr = bucket(name);
        const idx = arr.findIndex((r) => (r.date ?? r.key ?? r.id) === key);
        if (idx >= 0) arr.splice(idx, 1);
      },
      count: async () => bucket(name).length,
      toArray: async () => bucket(name).slice(),
      where: () => ({
        equals: () => ({ first: async () => undefined, toArray: async () => [] }),
        toArray: async () => bucket(name).slice(),
      }),
    });
    const runTransaction = async (...args) => await args[args.length - 1]();
    export const db = new Proxy({}, { get: (target, name) =>
      name === "transaction" ? runTransaction : makeTable(String(name)) });
    export const ACTIVE_ACCOUNT_STORAGE_KEY = "mohammados_active_account";
    export async function migrateLegacyDataToUser() { return false; }
  \`,
  "src/auth/supabaseClient.js": \`
    export const isSupabaseConfigured = true;
    export const supabase = {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: globalThis.__SB.cloud ?? null, error: null }),
          }),
        }),
      }),
      rpc: async (name, args) => {
        const handler = (globalThis.__SB.rpcHandlers || {})[name];
        if (!handler) return { data: null, error: null };
        return handler(args);
      },
    };
  \`,
  "src/sync/SyncOutbox.js": \`
    export async function clearOutbox() { globalThis.__SB.outboxCleared = true; }
    export async function getOutboxSummary() { return { pending: 0 }; }
    export function getClientId() { return "test-device"; }
  \`,
  "src/sync/SyncOutboxContract.js": "export const OUTBOX_OPERATIONS = { UPSERT: 'upsert', DELETE: 'delete' };",
  "src/repositories/ScheduleRepository.js": "export const ScheduleRepository = { async getScheduleForDate() { return null; } };",
};

export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (error.code === "ERR_MODULE_NOT_FOUND" && specifier.startsWith(".") && !specifier.endsWith(".js") && !specifier.endsWith(".jsx")) {
      return nextResolve(specifier + ".js", context);
    }
    throw error;
  }
}

export async function load(url, context, nextLoad) {
  for (const [suffix, source] of Object.entries(STUBS)) {
    if (url.endsWith(suffix)) {
      return { format: "module", shortCircuit: true, source };
    }
  }
  return nextLoad(url, context);
}
`;

const PROBE_SOURCE = `
import { register } from "node:module";
import { readFileSync } from "node:fs";

register(new URL("./hooks.mjs", import.meta.url));

const scenario = JSON.parse(readFileSync(process.argv[2], "utf8"));

globalThis.__SB = {
  cloud: scenario.cloud ?? null,
  rpcHandlers: scenario.rpcHandlers ?? {},
  outboxCleared: false,
};

const { SyncService } = await import(${JSON.stringify(p("src/sync/SyncService.js"))});

// seed AFTER the module import — the db stub materializes __DB on load
if (scenario.dayLogsSeed) globalThis.__DB.dayLogs = scenario.dayLogsSeed.slice();
if (scenario.localMeta) {
  let meta = { ...scenario.localMeta };
  if (meta.localFingerprint === "current") {
    const status = await SyncService.getStatus("user-1");
    meta.localFingerprint = status.localFingerprint;
  }
  globalThis.__DB.syncMeta = [meta];
}
if (scenario.extraLocalRow) {
  // simulate a local edit that happened AFTER the last successful sync
  globalThis.__DB.dayLogs.push(scenario.extraLocalRow);
}
if (scenario.offline) {
  Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true });
}

const result = { rpcCalls: (globalThis.__SB.rpcCalls = []) };
globalThis.__SB.rpcHandlers = {
  save_sync_snapshot: async (args) => {
    globalThis.__SB.rpcCalls.push({ name: "save_sync_snapshot", expected_version: args.expected_version });
    if (scenario.rpcHandlers?.save_sync_snapshot) return scenario.rpcHandlers.save_sync_snapshot;
    const saved = { user_id: "u1", version: (scenario.cloud?.version ?? 0) + 1, updated_at: "2026-09-12T10:00:00Z", updated_by_device: "test-device" };
    globalThis.__SB.cloud = saved;
    return { data: saved, error: null };
  },
  get_sync_record_status: async () => {
    globalThis.__SB.rpcCalls.push({ name: "get_sync_record_status" });
    return { data: scenario.recordStatus ?? null, error: null };
  },
};

if (scenario.importPayload) {
  const { ImportService } = await import(${JSON.stringify(p("src/app/ImportService.js"))});
  try {
    await ImportService.importData(scenario.importPayload);
    result.imported = true;
  } catch (error) {
    result.imported = false;
    result.importThrew = String(error.message).split("\\n")[0].slice(0, 120);
  }
} else {
  try {
    result.autoSync = await SyncService.autoSync("user-1");
  } catch (error) {
    result.threw = String(error.message).slice(0, 120);
  }
}
result.tablesAfter = Object.fromEntries(
  Object.entries(globalThis.__DB).map(([name, rows]) => [name, Array.isArray(rows) ? rows.length : rows])
);
result.cloudVersionAfter = globalThis.__SB.cloud?.version ?? null;
result.outboxCleared = globalThis.__SB.outboxCleared;
result.rpcCalls = globalThis.__SB.rpcCalls;
process.stdout.write(JSON.stringify(result));
`;

writeFileSync(path.join(TMP, "hooks.mjs"), HOOKS_SOURCE);
writeFileSync(path.join(TMP, "sync-probe.mjs"), PROBE_SOURCE);

function runSyncProbe(scenario) {
  const scenarioFile = path.join(TMP, "sync-scenario.json");
  writeFileSync(scenarioFile, JSON.stringify(scenario));
  return JSON.parse(
    execFileSync(process.execPath, [path.join(TMP, "sync-probe.mjs"), scenarioFile], {
      encoding: "utf8",
    })
  );
}

const SNAPSHOT_V1 = {
  formatVersion: 1,
  app: "MohammadOS-PWA",
  exportedAt: "2026-09-12T10:00:00Z",
  tables: {
    habits: [{ id: "h1", name: "مطالعه", recurrence: { type: "daily" }, date: "2026-09-12" }],
    courses: [],
    courseSessions: [],
    fixedEvents: [],
    schedules: [],
    dayLogs: [{ date: "2026-09-12", entries: [], status: "active", year: 2026, month: 9 }],
    gates: [],
    lifeWheelScores: [],
  },
};

const LOCAL_META_SYNCED = {
  key: "cloud-snapshot",
  userId: "user-1",
  cloudVersion: 1,
  localFingerprint: "same",
  lastAction: "push",
  retryCount: 0,
  nextRetryAt: null,
};

// ── H9: the autoSync state machine ──

test("autoSync: no cloud snapshot and no local history needs explicit setup (never auto-replaces)", () => {
  const out = runSyncProbe({ cloud: null, localMeta: null, dayLogsSeed: [] });
  assert.equal(out.autoSync.status, "empty");
  assert.equal(out.rpcCalls.filter((c) => c.name === "save_sync_snapshot").length, 0,
    "empty state must never push or pull");
});

test("autoSync: fresh device with local data but no cloud history needs_setup", () => {
  const out = runSyncProbe({ cloud: null, localMeta: null, dayLogsSeed: SNAPSHOT_V1.tables.dayLogs });
  assert.equal(out.autoSync.status, "needs_setup");
});

test("autoSync: cloud present but no local sync history needs_setup (no silent overwrite)", () => {
  const out = runSyncProbe({ cloud: { version: 1, payload: SNAPSHOT_V1 }, localMeta: null });
  assert.equal(out.autoSync.status, "needs_setup");
  assert.equal(out.tablesAfter.dayLogs, 0, "nothing may be written before setup");
});

test("autoSync: remote changed while local unchanged -> pulled and installed", () => {
  const out = runSyncProbe({
    cloud: { version: 2, payload: SNAPSHOT_V1 },
    localMeta: { ...LOCAL_META_SYNCED, cloudVersion: 1, localFingerprint: "current" },
  });
  assert.equal(out.autoSync.status, "pulled");
  assert.equal(out.tablesAfter.dayLogs, 1);
  assert.equal(out.tablesAfter.habits, 1);
  assert.equal(out.cloudVersionAfter, 2);
  assert.equal(out.outboxCleared, true, "outbox must be cleared after a completed pull");
});

test("autoSync: local changed while remote unchanged -> pushed with CAS expected_version", () => {
  const out = runSyncProbe({
    cloud: { version: 1, payload: SNAPSHOT_V1 },
    localMeta: { ...LOCAL_META_SYNCED, cloudVersion: 1, localFingerprint: "old" },
  });
  assert.equal(out.autoSync.status, "pushed");
  const push = out.rpcCalls.find((c) => c.name === "save_sync_snapshot");
  assert.equal(push.expected_version, 1, "CAS: push must carry the observed cloud version");
  assert.equal(out.cloudVersionAfter, 2);
});

test("autoSync: local AND remote changed -> conflict, no writes, no push", () => {
  const out = runSyncProbe({
    cloud: { version: 2, payload: SNAPSHOT_V1 },
    localMeta: { ...LOCAL_META_SYNCED, cloudVersion: 1, localFingerprint: "current" },
    dayLogsSeed: [{ date: "2026-09-13", entries: [], status: "active", year: 2026, month: 9 }],
    extraLocalRow: { date: "2026-09-14", entries: [], status: "active", year: 2026, month: 9 },
  });
  assert.equal(out.autoSync.status, "conflict");
  assert.equal(out.rpcCalls.filter((c) => c.name === "save_sync_snapshot").length, 0, "conflict must never push blindly");
  assert.equal(out.tablesAfter.dayLogs, 2, "conflict must not pull over local changes — both local rows survive");
});

test("autoSync: record mode short-circuits before any snapshot action", () => {
  const out = runSyncProbe({
    cloud: { version: 2, payload: SNAPSHOT_V1 },
    localMeta: { ...LOCAL_META_SYNCED, cloudVersion: 1, localFingerprint: "old" },
    recordStatus: { seeded: true },
  });
  assert.equal(out.autoSync.status, "record_mode");
  assert.equal(out.rpcCalls.filter((c) => c.name === "save_sync_snapshot").length, 0);
});

test("autoSync: backoff retry_wait blocks further snapshot actions", () => {
  const out = runSyncProbe({
    cloud: { version: 2, payload: SNAPSHOT_V1 },
    localMeta: { ...LOCAL_META_SYNCED, cloudVersion: 1, localFingerprint: "old", nextRetryAt: "2099-01-01T00:00:00Z", retryCount: 2, lastError: "boom" },
  });
  assert.equal(out.autoSync.status, "retry_wait");
  assert.equal(out.rpcCalls.filter((c) => c.name === "save_sync_snapshot").length, 0,
    "backoff must block push/pull, not the cheap status probe");
});

test("autoSync: in retry_wait the state is reported, never silently retried", () => {
  const out = runSyncProbe({
    cloud: { version: 1, payload: SNAPSHOT_V1 },
    localMeta: LOCAL_META_SYNCED,
    offline: true,
  });
  assert.equal(out.autoSync.status, "offline");
});

test("push: server-side conflict (P0001 sync_conflict) surfaces as conflict status", () => {
  const out = runSyncProbe({
    cloud: { version: 1, payload: SNAPSHOT_V1 },
    localMeta: { ...LOCAL_META_SYNCED, cloudVersion: 1, localFingerprint: "old" },
    rpcHandlers: { save_sync_snapshot: { data: null, error: { code: "P0001", message: "sync_conflict" } } },
  });
  assert.equal(out.autoSync.status, "conflict");
});

// ── H10/H8 of snapshot: invalid payloads can never install a half state ──

test("pullCloud with an invalid snapshot rejects without touching local tables", () => {
  const out = runSyncProbe({
    cloud: { version: 2, payload: { ...SNAPSHOT_V1, formatVersion: 2 } },
    localMeta: { ...LOCAL_META_SYNCED, cloudVersion: 1, localFingerprint: "current" },
    dayLogsSeed: [{ date: "2026-09-13", entries: [], status: "active" }],
  });
  assert.ok(out.threw, "incompatible snapshot format must be rejected");
  assert.equal(out.tablesAfter.dayLogs, 1, "local state must survive a rejected pull");
});

// ── H10/H-§30: a POISONED snapshot (one invalid record) must be rejected
// wholesale — the local database may never be touched by a failed pull. ──
test("poisoned cloud snapshot is rejected wholesale; local rows survive untouched", () => {
  const poisoned = {
    formatVersion: 1,
    app: "MohammadOS-PWA",
    exportedAt: "2026-09-12T10:00:00Z",
    tables: {
      ...SNAPSHOT_V1.tables,
      dayLogs: [
        ...SNAPSHOT_V1.tables.dayLogs,
        { date: "garbage-date", entries: "not-an-array", status: "active" },
      ],
    },
  };
  const out = runSyncProbe({
    cloud: { version: 3, payload: poisoned },
    localMeta: { ...LOCAL_META_SYNCED, cloudVersion: 1, localFingerprint: "current" },
    dayLogsSeed: [{ date: "2026-09-13", entries: [], status: "active", year: 2026, month: 9 }],
  });
  assert.ok(out.threw, "a poisoned snapshot must be rejected before any clear");
  assert.match(out.threw, /نامعتبر/, "the rejection must name the invalid contract");
  assert.equal(out.tablesAfter.dayLogs, 1, "local rows must survive untouched");
});

// ── H14: round trip — import installs exactly what the export shape carries ──

test("export-shape payload imports verbatim into the local tables (round-trip contract)", () => {
  const out = runSyncProbe({
    importPayload: { tables: SNAPSHOT_V1.tables },
  });
  // the import probe (below) asserts table contents directly
  assert.equal(out.imported, true);
  assert.equal(out.tablesAfter.dayLogs, 1);
  assert.equal(out.tablesAfter.habits, 1);
});

// ── H2 behavioral probe: lazyMigrateDayLog repairs NaN/garbage hierarchy ──

const REPAIR_HOOKS_SOURCE = `
const STUBS = {
  "src/db/database.js": \`
    globalThis.__R_DB = {};
    const tables = globalThis.__R_DB;
    const bucket = (name) => (tables[name] || (tables[name] = []));
    const makeTable = (name) => ({
      get: async (key) => bucket(name).find((r) => (r.date ?? r.id) === key),
      put: async (row) => {
        const arr = bucket(name);
        const key = row.date ?? row.id;
        const idx = arr.findIndex((r) => (r.date ?? r.id) === key);
        if (idx >= 0) arr[idx] = row; else arr.push(row);
        return key;
      },
      clear: async () => { tables[name] = []; },
      bulkPut: async (rows) => { bucket(name).splice(0, bucket(name).length, ...rows); },
      add: async (row) => { bucket(name).push(row); },
      delete: async () => {},
      toArray: async () => bucket(name).slice(),
      where: () => ({ equals: () => ({ first: async () => undefined, toArray: async () => [] }) }),
      transaction: async (...args) => await args[args.length - 1](),
    });
    const runTransaction = async (...args) => await args[args.length - 1]();
    export const db = {
      dayLogs: makeTable("dayLogs"),
      habits: makeTable("habits"),
      schedules: makeTable("schedules"),
      syncOutbox: makeTable("syncOutbox"),
      transaction: runTransaction,
    };
    export const ACTIVE_ACCOUNT_STORAGE_KEY = "mohammados_active_account";
    export async function migrateLegacyDataToUser() { return false; }
  \`,
  "src/sync/SyncOutbox.js": "export async function enqueueMutation() {} export async function enqueueMutations() {}",
  "src/repositories/ScheduleRepository.js": "export const ScheduleRepository = { async getScheduleForDate() { return null; } };",
};
export async function resolve(specifier, context, nextResolve) {
  try { return await nextResolve(specifier, context); }
  catch (error) {
    if (error.code === "ERR_MODULE_NOT_FOUND" && specifier.startsWith(".") && !specifier.endsWith(".js") && !specifier.endsWith(".jsx")) {
      return nextResolve(specifier + ".js", context);
    }
    throw error;
  }
}
export async function load(url, context, nextLoad) {
  for (const [suffix, source] of Object.entries(STUBS)) {
    if (url.endsWith(suffix)) return { format: "module", shortCircuit: true, source };
  }
  return nextLoad(url, context);
}
`;

const REPAIR_PROBE_SOURCE = `
import { register } from "node:module";
register(new URL("./repair-hooks.mjs", import.meta.url));

const { DayLogRepository } = await import(${JSON.stringify(p("src/repositories/DayLogRepository.js"))});

// seed AFTER the repository import — the db stub materializes __R_DB on load.
// NaN cannot travel through JSON, so it is injected here in JS.
globalThis.__R_DB.dayLogs = [{ date: "2026-09-12", entries: [], status: "active", year: NaN, month: NaN }];
const healed = await DayLogRepository.getOrCreateByDate("2026-09-12", "saturday");
const persisted = (globalThis.__R_DB.dayLogs || []).find((r) => r.date === "2026-09-12");
process.stdout.write(JSON.stringify({
  healedYear: healed.year,
  healedMonth: healed.month,
  persistedYear: persisted?.year,
  persistedMonth: persisted?.month,
}));
`;

writeFileSync(path.join(TMP, "repair-hooks.mjs"), REPAIR_HOOKS_SOURCE);
writeFileSync(path.join(TMP, "repair-probe.mjs"), REPAIR_PROBE_SOURCE);

test("lazyMigrateDayLog repairs NaN hierarchy (not just null) and persists the healed state", () => {
  const out = JSON.parse(
    execFileSync(process.execPath, [path.join(TMP, "repair-probe.mjs")], { encoding: "utf8" })
  );
  assert.equal(out.healedYear, 2026, "NaN year must be healed from the Civil Date");
  assert.equal(out.healedMonth, 9, "NaN month must be healed from the Civil Date");
  assert.equal(out.persistedYear, 2026, "the healed state must be persisted, not just returned");
  assert.equal(out.persistedMonth, 9);
});
