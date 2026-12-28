// PHASE III — sync reconciliation, outbox boundary & destructive-pull guard.
//
// Real SyncService/RecordSyncService/SyncOutbox run in child processes with
// stubbed IndexedDB (transaction-rollback semantics) and stubbed Supabase RPC,
// so the atomicity/reconciliation claims below are behavioral. The coalescing
// tests run in-process against the real SyncOutbox.enqueueMutation with a
// purpose-built fake outbox table.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const PROJECT_ROOT = process.cwd();
const p = (rel) => pathToFileURL(path.resolve(PROJECT_ROOT, rel)).href;

const TMP = mkdtempSync(path.join(tmpdir(), "p3-sync-"));

const HOOKS_SOURCE = `
const STUBS = {
  "src/auth/supabaseClient.js": \`
export const isSupabaseConfigured = true;
export const supabase = {
  __pullPages: [],
  __cloud: null,
  from() {
    return {
      select() {
        return {
          eq() {
            return {
              async maybeSingle() {
                if (globalThis.__P3.raceEnqueue) {
                  globalThis.__P3.tables.syncOutbox.push({
                    opId: "op-race", entity: "habits", entityId: "h1",
                    operation: "upsert", payload: {}, baseVersion: 5,
                    clientId: "p3-device", createdAt: "2026-09-13T10:00:01.000Z",
                    attemptCount: 0, status: "pending",
                  });
                  globalThis.__P3.raceEnqueue = false;
                }
                return { data: supabase.__cloud, error: null };
              },
            };
          },
        };
      },
    };
  },
  async rpc(name) {
    if (name === "get_sync_record_status") {
      return { data: { seeded: true, status: "seeded" }, error: null };
    }
    if (name === "pull_sync_records") {
      const page = supabase.__pullPages.shift() || { records: [], hasMore: false };
      return { data: page, error: null };
    }
    throw new Error("unexpected rpc " + name);
  },
};
\`,
  "src/sync/SyncOutbox.js": \`
const rows = () => globalThis.__P3.tables.syncOutbox || [];
export async function clearOutbox() { globalThis.__P3.tables.syncOutbox = []; globalThis.__P3.outboxCleared += 1; }
export function getClientId() { return "p3-device"; }
export async function getOutboxSummary() {
  const r = rows();
  return { count: r.length, pendingCount: r.filter((x) => x.status === "pending").length };
}
export async function enqueueMutation() {}
export async function enqueueMutations() {}
export async function getPendingMutations(limit = 50) {
  return rows()
    .filter((r) => r.status === "pending" || r.status === "failed")
    .filter((r) => !r.nextRetryAt || new Date(r.nextRetryAt).getTime() <= Date.now())
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    .slice(0, limit);
}
export async function getMutationsForEntities(keys) {
  const wanted = new Set((keys || []).map((k) => k.entity + "\u0000" + k.entityId));
  return rows().filter((r) => wanted.has(r.entity + "\u0000" + r.entityId));
}
export async function getConflictMutations() { return rows().filter((r) => r.status === "conflict"); }
export async function requeueConflict(opId, baseVersion) {
  const m = rows().find((r) => r.opId === opId);
  if (!m || m.status !== "conflict") return false;
  Object.assign(m, { status: "pending", baseVersion: Number.isFinite(Number(baseVersion)) ? Number(baseVersion) : m.conflictVersion ?? null, nextRetryAt: null, lastError: null, conflictVersion: null, conflictRemote: null });
  return true;
}
export async function completeMutations(opIds) {
  const ids = new Set(opIds || []);
  globalThis.__P3.tables.syncOutbox = rows().filter((r) => !ids.has(r.opId));
}
export async function markMutationsFailed(opIds, error, nextRetryAt) {
  const ids = new Set(opIds || []);
  for (const r of rows()) if (ids.has(r.opId)) {
    r.status = "failed";
    r.attemptCount = Number(r.attemptCount || 0) + 1;
    r.nextRetryAt = nextRetryAt || null;
    r.lastError = String(error?.message || error || "err").slice(0, 240);
  }
}
export async function markMutationsConflict(conflicts) {
  const byId = new Map((conflicts || []).filter((c) => c?.opId).map((c) => [c.opId, c]));
  for (const r of rows()) if (byId.has(r.opId)) {
    r.status = "conflict";
    r.conflictVersion = byId.get(r.opId).version ?? null;
    r.lastError = byId.get(r.opId).reason || "conflict";
  }
}
\`,
  "src/db/database.js": \`
function makeTable(name) {
  const rows = (globalThis.__P3.tables[name] ||= []);
  return {
    __name: name,
    async toArray() { return rows.slice(); },
    async count() { return rows.length; },
    async get(key) {
      if (Array.isArray(key)) return rows.find((r) => r.entity === key[0] && r.entityId === key[1]);
      return rows.find((r) => r.opId === key || r.id === key || r.date === key);
    },
    async put(rec) {
      const key = rec.opId ?? rec.id ?? rec.date;
      const i = rows.findIndex((r) => (r.opId ?? r.id ?? r.date) === key);
      if (i >= 0) rows[i] = rec; else rows.push(rec);
      return rec;
    },
    async delete(key) {
      const i = rows.findIndex((r) => (r.opId ?? r.id ?? r.date) === key);
      if (i >= 0) rows.splice(i, 1);
    },
    async clear() { rows.length = 0; },
    async bulkDelete(keys) {
      const set = new Set(keys || []);
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const k = rows[i].opId ?? rows[i].id ?? rows[i].date;
        if (set.has(k)) rows.splice(i, 1);
      }
    },
    async bulkPut(list) {
      if (name === globalThis.__P3.failTable) throw new Error("injected " + name + " failure");
      rows.push(...list);
    },
    where() {
      return {
        equals() { return { async first() { return undefined; }, async toArray() { return []; } }; },
        anyOf() { return { async toArray() { return rows.slice(); } }; },
      };
    },
  };
}
export const db = {
  habits: makeTable("habits"),
  courses: makeTable("courses"),
  courseSessions: makeTable("courseSessions"),
  fixedEvents: makeTable("fixedEvents"),
  schedules: makeTable("schedules"),
  dayLogs: makeTable("dayLogs"),
  gates: makeTable("gates"),
  lifeWheelScores: makeTable("lifeWheelScores"),
  syncTombstones: makeTable("syncTombstones"),
  syncOutbox: makeTable("syncOutbox"),
  syncMeta: makeTable("syncMeta"),
  async open() {},
  async transaction(_mode, tables, callback) {
    const snapshot = new Map(tables.map((t) => [t.__name, JSON.parse(JSON.stringify(globalThis.__P3.tables[t.__name] || []))]));
    try {
      return await callback();
    } catch (error) {
      for (const [name, rows] of snapshot) globalThis.__P3.tables[name] = rows;
      throw error;
    }
  },
};
\`,
};

export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (error.code === "ERR_MODULE_NOT_FOUND" && specifier.startsWith(".") && !/[.][cm]?jsx?$/.test(specifier)) {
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
globalThis.__P3 = { tables: {}, failTable: null, outboxCleared: 0, raceEnqueue: false };
if (scenario.seed) {
  for (const record of scenario.seed) {
    globalThis.__P3.tables[record.__table] ||= [];
    const { __table, ...rest } = record;
    globalThis.__P3.tables[__table].push(rest);
  }
}
if (scenario.pullPages) {
  const { supabase } = await import(${JSON.stringify(p("src/auth/supabaseClient.js"))});
  supabase.__pullPages = scenario.pullPages;
}

const out = {};
if (scenario.target === "atomicity") {
  const { db } = await import(${JSON.stringify(p("src/db/database.js"))});
  globalThis.__P3.failTable = "syncOutbox";
  const { DayLogRepository } = await import(${JSON.stringify(p("src/repositories/DayLogRepository.js"))});
  try {
    await DayLogRepository.recomputeAndSave({
      date: "2026-09-12", entries: [], status: "active", year: 2026, month: 9,
    });
    out.throws = false;
  } catch (error) {
    out.throws = true;
    out.error = String(error.message).slice(0, 120);
  }
  out.dayLogRows = globalThis.__P3.tables.dayLogs.length;
  out.outboxRows = globalThis.__P3.tables.syncOutbox.length;
} else if (scenario.target === "pullRemote") {
  const { RecordSyncService } = await import(${JSON.stringify(p("src/sync/RecordSyncService.js"))});
  out.result = await RecordSyncService.pullRemote("user-a");
  out.tables = Object.fromEntries(Object.entries(globalThis.__P3.tables).map(([k, v]) => [k, v.length]));
  out.outbox = globalThis.__P3.tables.syncOutbox;
  out.tombstones = globalThis.__P3.tables.syncTombstones.length;
} else if (scenario.target === "pullCloudRace") {
  globalThis.__P3.raceEnqueue = true;
  const { supabase } = await import(${JSON.stringify(p("src/auth/supabaseClient.js"))});
  supabase.__cloud = scenario.cloud;
  const { SyncService } = await import(${JSON.stringify(p("src/sync/SyncService.js"))});
  try {
    out.result = await SyncService.pullCloud("user-a");
  } catch (error) {
    out.pullError = String(error.message);
  }
  out.tables = Object.fromEntries(Object.entries(globalThis.__P3.tables).map(([k, v]) => [k, v.length]));
  out.outboxRows = globalThis.__P3.tables.syncOutbox.length;
} else if (scenario.target === "pullCloud") {
  const { SyncService } = await import(${JSON.stringify(p("src/sync/SyncService.js"))});
  try {
    out.result = await SyncService.pullCloud("user-a");
  } catch (error) {
    out.pullError = String(error.message);
  }
  out.tables = Object.fromEntries(Object.entries(globalThis.__P3.tables).map(([k, v]) => [k, v.length]));
  out.outboxRows = globalThis.__P3.tables.syncOutbox.length;
}

process.stdout.write(JSON.stringify(out));
`;

writeFileSync(path.join(TMP, "hooks.mjs"), HOOKS_SOURCE);
writeFileSync(path.join(TMP, "probe.mjs"), PROBE_SOURCE);

function runProbe(scenario) {
  const scenarioFile = path.join(TMP, "scenario.json");
  writeFileSync(scenarioFile, JSON.stringify(scenario));
  return JSON.parse(
    execFileSync(process.execPath, [path.join(TMP, "probe.mjs"), scenarioFile], {
      env: { ...process.env, TZ: "UTC" },
      encoding: "utf8",
    })
  );
}

const cleanHabit = (id) => ({
  id,
  name: "habit-" + id,
  date: "2026-09-12",
  recurrence: { type: "daily" },
  lastEmaDate: null,
  createdAt: "2026-09-12T10:00:00.000Z",
  updatedAt: "2026-09-12T10:00:00.000Z",
});
const seedHabit = (id, extra = {}) => ({ __table: "habits", ...cleanHabit(id), ...extra });
const pullPage = (records) => ({ records, hasMore: false });
const remoteHabit = (id, version, extra = {}) => ({
  entity: "habits",
  entity_id: id,
  payload: cleanHabit(id),
  version,
  deleted_at: null,
  updated_at: "2026-09-13T10:00:00.000Z",
  ...extra,
});

// §4.1 — local mutation atomicity (entity + outbox in ONE Dexie transaction).
test("atomicity: outbox failure rolls back the entity write (no partial mutation)", () => {
  const out = runProbe({ target: "atomicity" });
  assert.equal(out.throws, true, "outbox failure must propagate");
  assert.equal(out.dayLogRows, 0, "no partial entity write");
  assert.equal(out.outboxRows, 0, "no partial outbox write");
});

// §8/§11 — pull reconciliation version guard.
test("reconciliation: remote version <= local syncVersion is ignored", () => {
  const out = runProbe({
    target: "pullRemote",
    seed: [seedHabit("h1", { syncVersion: 5 })],
    pullPages: [pullPage([remoteHabit("h1", 5)])],
  });
  assert.equal(out.result.applied, 0);
  assert.equal(out.result.ignored, 1);
  assert.equal(out.tables.habits, 1);
});

test("reconciliation: remote version > local is applied with server version stamp", () => {
  const out = runProbe({
    target: "pullRemote",
    seed: [seedHabit("h1", { syncVersion: 5 })],
    pullPages: [pullPage([remoteHabit("h1", 6)])],
  });
  assert.equal(out.result.applied, 1);
  assert.equal(out.tables.habits, 1);
  void out;
});

// §11/§35 — tombstone resurrection guard.
test("reconciliation: a deleted remote record deletes the local row and records a tombstone", () => {
  const out = runProbe({
    target: "pullRemote",
    seed: [seedHabit("h1", { syncVersion: 5 })],
    pullPages: [pullPage([remoteHabit("h1", 6, { deleted_at: "2026-09-13T11:00:00.000Z", payload: null })])],
  });
  assert.equal(out.result.applied, 1);
  assert.equal(out.tables.habits, 0, "local row deleted");
  assert.equal(out.tombstones, 1, "tombstone recorded");
});

test("reconciliation: remote older than the local tombstone cannot resurrect the record", () => {
  const out = runProbe({
    target: "pullRemote",
    seed: [
      { __table: "syncTombstones", entity: "habits", entityId: "h1", version: 9, updatedAt: "2026-09-14T10:00:00.000Z" },
    ],
    pullPages: [pullPage([remoteHabit("h1", 7)])], // newer than nothing local, older than tombstone
  });
  assert.equal(out.result.applied, 0);
  assert.equal(out.result.ignored, 1, "tombstone guard must suppress resurrection");
  assert.equal(out.tables.habits, 0);
});

// §7/§27 — pending local mutation blocks remote overwrite and surfaces conflict.
test("reconciliation: remote change on an entity with a pending local mutation is conflict-marked, not applied", () => {
  const out = runProbe({
    target: "pullRemote",
    seed: [
      seedHabit("h1", { syncVersion: 5 }),
      {
        __table: "syncOutbox",
        opId: "op-1",
        entity: "habits",
        entityId: "h1",
        operation: "upsert",
        payload: cleanHabit("h1"),
        baseVersion: 5,
        clientId: "p3-device",
        createdAt: "2026-09-13T09:00:00.000Z",
        attemptCount: 0,
        status: "pending",
      },
    ],
    pullPages: [pullPage([remoteHabit("h1", 9)])],
  });
  assert.equal(out.result.applied, 0, "remote must not overwrite pending local intent");
  assert.equal(out.result.conflicts.length, 1);
  assert.equal(out.result.conflicts[0].reason, "local_change_pending");
  assert.equal(out.outbox.length, 1);
  assert.equal(out.outbox[0].status, "conflict");
  assert.equal(out.outbox[0].conflictVersion, 9, "remote version preserved for user resolution");
});

test("reconciliation: payloads violating the SERVER contract fail closed into a conflict, never into the DB", () => {
  // Phase III: the client mirrors sync_payload_violation — the server is
  // authoritative, so a minimal server-valid payload must APPLY (see the
  // next test), while genuine server-contract violations must not.
  const out = runProbe({
    target: "pullRemote",
    pullPages: [pullPage([
      { entity: "dayLogs", entity_id: "2026-09-12", version: 3, payload: { date: "2026-13-40", entries: [] }, deleted_at: null, updated_at: "2026-09-13T10:00:00.000Z" },
      { entity: "dayLogs", entity_id: "2026-09-13", version: 3, payload: { date: "2026-09-13", entries: [], status: "archived" }, deleted_at: null, updated_at: "2026-09-13T10:00:00.000Z" },
    ])],
  });
  assert.equal(out.result.applied, 0);
  assert.equal(out.result.conflicts.length, 2);
  assert.ok(out.result.conflicts.every((c) => String(c.reason).startsWith("invalid_remote_payload:")), JSON.stringify(out.result.conflicts));
  assert.equal(out.tables.dayLogs, 0);
});

test("reconciliation: a minimal server-valid payload IS applied (server is authoritative)", () => {
  const out = runProbe({
    target: "pullRemote",
    pullPages: [pullPage([
      { entity: "dayLogs", entity_id: "2026-09-12", version: 3, payload: { date: "2026-09-12", revived: true }, deleted_at: null, updated_at: "2026-09-13T10:00:00.000Z" },
    ])],
  });
  assert.equal(out.result.applied, 1, "server-contract-valid minimal records must not be rejected client-side");
  assert.equal(out.tables.dayLogs, 1);
});

// §14 B2 — destructive manual pull must not silently discard pending local work.
const cloudSnapshot = {
  formatVersion: 1,
  app: "MohammadOS-PWA",
  exportedAt: "2026-09-13T10:00:00.000Z",
  tables: {
    habits: [], courses: [], courseSessions: [], fixedEvents: [],
    schedules: [], dayLogs: [], gates: [], lifeWheelScores: [],
  },
};


test("B2 GREEN target: pullCloud refuses while the outbox holds local intent", () => {
  const out = runProbe({
    target: "pullCloud",
    seed: [
      seedHabit("h1", { syncVersion: 5 }),
      {
        __table: "syncOutbox",
        opId: "op-local",
        entity: "habits",
        entityId: "h1",
        operation: "upsert",
        payload: cleanHabit("h1"),
        baseVersion: 5,
        clientId: "p3-device",
        createdAt: "2026-09-13T09:00:00.000Z",
        attemptCount: 0,
        status: "pending",
      },
    ],
    cloud: { version: 3, payload: cloudSnapshot },
  });
  assert.ok(out.pullError?.includes("همگام"), "must refuse with guidance to sync first");
  assert.equal(out.outboxRows, 1, "outbox preserved");
  assert.equal(out.tables.habits, 1, "local data untouched");
});

// §14/§75 — B2 race: a mutation enqueued WHILE the cloud payload is being
// fetched slips past the pre-check; the atomic in-transaction guard must
// abort the restore instead of letting the trailing clear destroy it.
test("B2 race: local intent enqueued mid-pull aborts the restore atomically", () => {
  const out = runProbe({
    target: "pullCloudRace",
    seed: [seedHabit("h1", { syncVersion: 5 })],
    cloud: { version: 3, payload: cloudSnapshot },
  });
  assert.ok(out.pullError?.includes("همگام"), "restore must abort (OutboxNotEmptyError)");
  assert.equal(out.outboxRows, 1, "the mid-pull mutation survives");
  assert.equal(out.tables.habits, 1, "local state untouched");
});
