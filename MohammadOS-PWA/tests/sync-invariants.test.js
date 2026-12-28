// Sync invariant tests — data-loss and idempotency properties.
//
// Runs the REAL SyncOutbox / SyncService / RecordSyncService in a child
// process against a scriptable fake database + Supabase client, following the
// repository's established probe-harness pattern (see record-sync.test.js).
// Concurrency windows are reproduced deterministically by having the fake
// network layer mutate the fake outbox right before its response resolves —
// exactly what a real concurrent local edit does while an RPC is in flight.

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
const TMP = mkdtempSync(path.join(tmpdir(), "si-sync-"));

const HOOKS_SOURCE = `
const TABLE_NAMES = [
  "habits", "courses", "courseSessions", "fixedEvents", "schedules",
  "dayLogs", "gates", "lifeWheelScores",
  "syncOutbox", "syncTombstones", "syncMeta",
];

function rowKey(rec) {
  return rec.opId ?? rec.id ?? rec.date ?? rec.key
    ?? (rec.entity !== undefined && rec.entityId !== undefined
      ? rec.entity + "\\u0000" + rec.entityId
      : JSON.stringify(rec).slice(0, 40));
}

function indexKey(index) {
  if (index.startsWith("[")) return index.slice(1, -1).split("+")[0];
  return index;
}

function makeTable(name) {
  const rows = () => globalThis.__SI.tables[name] ||= [];
  const findIndex = (key) => rows().findIndex((r) => rowKey(r) === key);
  return {
    __name: name,
    async toArray() { return rows().slice(); },
    async count() { return rows().length; },
    async get(key) {
      if (Array.isArray(key)) {
        return rows().find((r) => r.entity === key[0] && r.entityId === key[1]) ?? null;
      }
      return rows().find((r) => rowKey(r) === key) ?? null;
    },
    async bulkGet(keys) {
      const result = [];
      for (const key of keys) result.push(await this.get(key));
      return result;
    },
    async put(rec) {
      const i = findIndex(rowKey(rec));
      if (i >= 0) rows()[i] = rec; else rows().push(rec);
      return rec;
    },
    async bulkPut(list) { for (const rec of list) await this.put(rec); return list; },
    async add(rec) { rows().push(rec); return rec; },
    async delete(key) {
      if (Array.isArray(key)) {
        const i = rows().findIndex((r) => r.entity === key[0] && r.entityId === key[1]);
        if (i >= 0) rows().splice(i, 1);
        return;
      }
      const i = findIndex(key);
      if (i >= 0) rows().splice(i, 1);
    },
    async bulkDelete(keys) {
      for (const key of keys) await this.delete(key);
    },
    async clear() { rows().length = 0; },
    where(index) {
      const keyOf = indexKey(index);
      const eqRows = (value) => rows().filter((r) => r[keyOf] === value);
      return {
        anyOf: (statuses) => ({
          async toArray() { return rows().filter((r) => statuses.includes(r.status)); },
        }),
        equals: (value) => ({
          async first() { return eqRows(value)[0] ?? null; },
          async toArray() { return eqRows(value); },
          filter: (fn) => ({
            async first() { return eqRows(value).find(fn) ?? null; },
            async toArray() { return eqRows(value).filter(fn); },
          }),
        }),
        filter: (fn) => ({
          async first() { return rows().find(fn) ?? null; },
          async toArray() { return rows().filter(fn); },
        }),
        between: (a, b) => ({
          async toArray() {
            return rows().filter((r) => {
              const v = r[keyOf];
              return v !== undefined && String(v) >= String(a) && String(v) <= String(b);
            });
          },
        }),
        aboveOrEqual: (v) => ({ async toArray() { return rows().filter((r) => String(r[keyOf]) >= String(v)); } }),
        belowOrEqual: (v) => ({ async toArray() { return rows().filter((r) => String(r[keyOf]) <= String(v)); } }),
      };
    },
  };
}

const DB_STUB = \`
const TABLE_NAMES = [
  "habits", "courses", "courseSessions", "fixedEvents", "schedules",
  "dayLogs", "gates", "lifeWheelScores",
  "syncOutbox", "syncTombstones", "syncMeta",
];

function rowKey(rec) {
  return rec.opId ?? rec.id ?? rec.date ?? rec.key
    ?? (rec.entity !== undefined && rec.entityId !== undefined
      ? rec.entity + "\\\\u0000" + rec.entityId
      : JSON.stringify(rec).slice(0, 40));
}

function indexKey(index) {
  if (index.startsWith("[")) return index.slice(1, -1).split("+")[0];
  return index;
}

function makeTable(name) {
  const rows = () => globalThis.__SI.tables[name] ||= [];
  const findIndex = (key) => rows().findIndex((r) => rowKey(r) === key);
  return {
    __name: name,
    async toArray() { return rows().slice(); },
    async count() { return rows().length; },
    async get(key) {
      if (Array.isArray(key)) {
        return rows().find((r) => r.entity === key[0] && r.entityId === key[1]) ?? null;
      }
      return rows().find((r) => rowKey(r) === key) ?? null;
    },
    async bulkGet(keys) {
      const result = [];
      for (const key of keys) result.push(await this.get(key));
      return result;
    },
    async put(rec) {
      const i = findIndex(rowKey(rec));
      if (i >= 0) rows()[i] = rec; else rows().push(rec);
      return rec;
    },
    async bulkPut(list) { for (const rec of list) await this.put(rec); return list; },
    async add(rec) { rows().push(rec); return rec; },
    async delete(key) {
      if (Array.isArray(key)) {
        const i = rows().findIndex((r) => r.entity === key[0] && r.entityId === key[1]);
        if (i >= 0) rows().splice(i, 1);
        return;
      }
      const i = findIndex(key);
      if (i >= 0) rows().splice(i, 1);
    },
    async bulkDelete(keys) {
      for (const key of keys) await this.delete(key);
    },
    async clear() { rows().length = 0; },
    where(index) {
      const keyOf = indexKey(index);
      const eqRows = (value) => rows().filter((r) => r[keyOf] === value);
      return {
        anyOf: (statuses) => ({
          async toArray() { return rows().filter((r) => statuses.includes(r.status)); },
        }),
        equals: (value) => ({
          async first() { return eqRows(value)[0] ?? null; },
          async toArray() { return eqRows(value); },
          filter: (fn) => ({
            async first() { return eqRows(value).find(fn) ?? null; },
            async toArray() { return eqRows(value).filter(fn); },
          }),
        }),
        filter: (fn) => ({
          async first() { return rows().find(fn) ?? null; },
          async toArray() { return rows().filter(fn); },
        }),
        between: (a, b) => ({
          async toArray() {
            return rows().filter((r) => {
              const v = r[keyOf];
              return v !== undefined && String(v) >= String(a) && String(v) <= String(b);
            });
          },
        }),
        aboveOrEqual: (v) => ({ async toArray() { return rows().filter((r) => String(r[keyOf]) >= String(v)); } }),
        belowOrEqual: (v) => ({ async toArray() { return rows().filter((r) => String(r[keyOf]) <= String(v)); } }),
      };
    },
  };
}

export const db = Object.fromEntries(TABLE_NAMES.map((name) => [name, makeTable(name)]));
Object.assign(db, {
  async open() {},
  // Dexie accepts (mode, tables[], callback) and (mode, ...tables, callback).
  async transaction(_mode, ...rest) {
    const callback = rest[rest.length - 1];
    const tables = rest.slice(0, -1).flatMap((t) => (Array.isArray(t) ? t : [t]));
    const touched = tables.map((t) => t.__name);
    const snapshot = touched.map((name) => [name, structuredClone(globalThis.__SI.tables[name] || [])]);
    try {
      return await callback();
    } catch (error) {
      for (const [name, rows] of snapshot) globalThis.__SI.tables[name] = rows;
      throw error;
    }
  },
});
\`;

const SUPABASE_STUB = \`
export const isSupabaseConfigured = true;
export const supabase = {
  async rpc(name) {
    const plan = globalThis.__SI.rpcPlan || [];
    const entry = plan.find((item) => item.rpc === name && !item.used)
      ?? plan.find((item) => item.rpc === name && item.repeat);
    if (!entry) throw new Error("unexpected rpc " + name);
    if (entry.action === "mergeOutboxRow") {
      // Deterministically reproduce the mid-flight local edit: a concurrent
      // enqueueMutation merge REPLACES the stored row (real Dexie put), so
      // the earlier getPendingMutations read keeps the old payload — mimic
      // clone-on-read by replacing the row object, never mutating in place.
      const outbox = globalThis.__SI.tables.syncOutbox ||= [];
      const i = outbox.findIndex((r) => r.opId === entry.mergeOpId);
      if (i >= 0) outbox[i] = structuredClone(entry.mergedRow);
    }
    entry.used = true;
    return { data: structuredClone(entry.response ?? {}), error: entry.error ?? null };
  },
  from(table) {
    return {
      select: () => ({
        eq: () => ({
          maybeSingle: async () => {
            const item = (globalThis.__SI.rpcPlan || []).find((x) => x.from === table);
            if (!item) throw new Error("unexpected snapshot read " + table);
            if (item.action === "enqueueOutboxRow") {
              // A concurrent local edit lands while the cloud read is in flight.
              (globalThis.__SI.tables.syncOutbox ||= []).push(structuredClone(item.enqueueRow));
            }
            return { data: item.response ?? null, error: null };
          },
        }),
      }),
    };
  },
};
\`;

const STUBS = {
  "src/db/database.js": DB_STUB,
  "src/auth/supabaseClient.js": SUPABASE_STUB,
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
globalThis.__SI = { tables: {}, rpcPlan: scenario.rpcPlan || [] };
for (const record of scenario.seed || []) {
  const { __table, ...rest } = record;
  (globalThis.__SI.tables[__table] ||= []).push(structuredClone(rest));
}

const out = {};
try {
  if (scenario.target === "pullCloud") {
    const { SyncService } = await import(${JSON.stringify(p("src/sync/SyncService.js"))});
    try {
      out.result = await SyncService.pullCloud("user-1");
    } catch (error) {
      out.pullError = String(error.message);
    }
  } else if (scenario.target === "autoSync") {
    const { SyncService } = await import(${JSON.stringify(p("src/sync/SyncService.js"))});
    out.result = await SyncService.autoSync("user-1");
  } else if (scenario.target === "pushPending") {
    const { RecordSyncService } = await import(${JSON.stringify(p("src/sync/RecordSyncService.js"))});
    out.result = await RecordSyncService.pushPending("user-1");
  } else if (scenario.target === "pullRemote") {
    const { RecordSyncService } = await import(${JSON.stringify(p("src/sync/RecordSyncService.js"))});
    out.result = await RecordSyncService.pullRemote("user-1");
  }
  out.tables = globalThis.__SI.tables;
} catch (error) {
  out.fatal = String(error && error.stack || error);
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
      encoding: "utf8",
    })
  );
}

// ── Fixtures ──

const habitV2 = {
  __table: "habits",
  id: "h1",
  name: "مطالعه",
  date: "2026-09-12",
  recurrence: { type: "daily" },
  lastEmaDate: null,
  createdAt: "2026-09-12T10:00:00.000Z",
  updatedAt: "2026-09-12T10:00:00.000Z",
  syncVersion: 2,
};

const pendingUpsert = {
  __table: "syncOutbox",
  opId: "op-h1",
  entity: "habits",
  entityId: "h1",
  operation: "upsert",
  payload: habitV2,
  baseVersion: 2,
  status: "pending",
  attemptCount: 0,
  nextRetryAt: null,
  createdAt: "2026-09-13T08:00:00.000Z",
  clientId: "device-1",
};

const seededStatus = {
  rpc: "get_sync_record_status",
  response: { seeded: true, status: "seeded", recordCount: 1 },
};

function emptySnapshotPayload() {
  return {
    formatVersion: 1,
    tables: {
      habits: [], courses: [], courseSessions: [], fixedEvents: [],
      schedules: [], dayLogs: [], gates: [], lifeWheelScores: [],
    },
  };
}

function pullPage(records) {
  return [
    seededStatus,
    { rpc: "pull_sync_records", response: { status: "ok", records, hasMore: false, nextCursor: null } },
  ];
}

// ── P1: a pull must never destroy pending local intent ──

test("P1a: snapshot pull is refused while the outbox holds pending mutations", () => {
  const out = runProbe({
    target: "pullCloud",
    seed: [habitV2, pendingUpsert],
    rpcPlan: [
      { from: "sync_snapshots", response: { user_id: "user-1", version: 9, payload: emptySnapshotPayload() } },
    ],
  });
  assert.ok(out.pullError, "pull must fail closed with a pending outbox");
  assert.equal((out.tables.habits || []).filter((r) => r.id === "h1").length, 1, "local record must survive");
  assert.equal((out.tables.syncOutbox || []).length, 1, "pending mutation must survive");
});

test("P1b: a mutation enqueued during the pull window survives the snapshot apply (TOCTOU)", () => {
  // The outbox is empty at the pre-check; the concurrent edit lands while the
  // cloud snapshot is being fetched — exactly the race window the pre-check
  // cannot close. The authoritative guard must sit inside the apply
  // transaction, otherwise clearOutbox() silently destroys the new intent.
  const out = runProbe({
    target: "pullCloud",
    rpcPlan: [
      {
        from: "sync_snapshots",
        action: "enqueueOutboxRow",
        enqueueRow: {
          __table: "syncOutbox",
          opId: "op-late",
          entity: "habits",
          entityId: "h2",
          operation: "upsert",
          payload: {
            id: "h2", name: "جدید", date: "2026-09-14", recurrence: { type: "daily" },
            lastEmaDate: null,
            createdAt: "2026-09-14T10:00:00.000Z", updatedAt: "2026-09-14T10:00:00.000Z",
          },
          baseVersion: null,
          status: "pending",
          attemptCount: 0,
          nextRetryAt: null,
          createdAt: "2026-09-14T10:00:00.000Z",
          clientId: "device-1",
        },
        response: { user_id: "user-1", version: 9, payload: emptySnapshotPayload() },
      },
    ],
  });
  assert.ok(out.pullError, "pull must abort when intent appears mid-flight");
  assert.equal((out.tables.syncOutbox || []).length, 1, "late mutation must survive");
  assert.equal(out.tables.syncOutbox?.[0]?.opId, "op-late");
});

// ── P2: an accepted push must not destroy a mid-flight merge ──

test("P2a: push keeps a mutation whose payload was merged while the RPC was in flight", () => {
  const editedHabit = { ...habitV2, name: "مطالعهٔ ویرایش‌شده", updatedAt: "2026-09-13T09:00:00.000Z" };
  const out = runProbe({
    target: "pushPending",
    seed: [habitV2, pendingUpsert],
    rpcPlan: [
      seededStatus,
      {
        rpc: "apply_sync_mutations",
        action: "mergeOutboxRow",
        mergeOpId: "op-h1",
        mergedRow: { ...pendingUpsert, payload: editedHabit },
        response: { accepted: [{ opId: "op-h1", entity: "habits", entityId: "h1", version: 3, updatedAt: "2026-09-13T08:30:00.000Z" }], conflicts: [] },
      },
    ],
  });
  assert.equal(out.result?.status, "synced");
  const outboxRow = (out.tables.syncOutbox || []).find((r) => r.opId === "op-h1");
  assert.ok(outboxRow, "merged mutation must survive — completing it drops the newer edit");
  assert.equal(outboxRow.payload.name, "مطالعهٔ ویرایش‌شده", "the newer payload must be preserved for the next push");
  assert.equal(outboxRow.status, "pending");
  assert.equal(outboxRow.baseVersion, 3, "re-based on the accepted version so the next push CAS-succeeds");
  assert.equal((out.tables.habits || []).find((r) => r.id === "h1")?.syncVersion, 3);
});

test("P2b: push completes a mutation whose payload was not changed mid-flight", () => {
  const out = runProbe({
    target: "pushPending",
    seed: [habitV2, pendingUpsert],
    rpcPlan: [
      seededStatus,
      {
        rpc: "apply_sync_mutations",
        response: { accepted: [{ opId: "op-h1", entity: "habits", entityId: "h1", version: 3, updatedAt: "2026-09-13T08:30:00.000Z" }], conflicts: [] },
      },
    ],
  });
  assert.equal(out.result?.status, "synced");
  assert.equal((out.tables.syncOutbox || []).length, 0, "unmodified accepted mutation must be completed");
  assert.equal((out.tables.habits || []).find((r) => r.id === "h1")?.syncVersion, 3);
});

// ── P3: pending intent survives unrelated record pulls ──

test("P3: pulling an unrelated remote record leaves pending mutations untouched", () => {
  const remoteHabit = {
    entity: "habits",
    entity_id: "h9",
    payload: {
      id: "h9", name: "ورزش", date: "2026-09-12", recurrence: { type: "daily" },
      lastEmaDate: null,
      createdAt: "2026-09-12T10:00:00.000Z", updatedAt: "2026-09-12T10:00:00.000Z",
    },
    version: 9,
    deleted_at: null,
    updated_at: "2026-09-13T10:00:00.000Z",
  };
  const out = runProbe({
    target: "pullRemote",
    seed: [habitV2, pendingUpsert],
    rpcPlan: pullPage([remoteHabit]),
  });
  assert.equal(out.result?.applied, 1);
  const outboxRow = (out.tables.syncOutbox || []).find((r) => r.opId === "op-h1");
  assert.ok(outboxRow, "pending mutation must survive an unrelated pull");
  assert.equal(outboxRow.payload.id, "h1");
  assert.equal((out.tables.habits || []).filter((r) => r.id === "h1").length, 1, "local h1 must not be touched");
});

// ── P4/P5: stale-remote rejection and tombstone monotonicity ──

test("P4: a remote record older than the local version is ignored", () => {
  const remoteOlder = {
    entity: "habits",
    entity_id: "h1",
    payload: { ...habitV2, name: "قدیمی" },
    version: 1,
    deleted_at: null,
    updated_at: "2026-09-11T10:00:00.000Z",
  };
  const out = runProbe({
    target: "pullRemote",
    seed: [habitV2],
    rpcPlan: pullPage([remoteOlder]),
  });
  assert.equal(out.result?.ignored, 1);
  assert.equal((out.tables.habits || []).find((r) => r.id === "h1")?.name, "مطالعه");
});

test("P5a: a remote active record at the tombstone version cannot resurrect the deletion", () => {
  const remoteAtTombstone = {
    entity: "habits",
    entity_id: "h1",
    payload: { ...habitV2, name: "بازگشت؟" },
    version: 5,
    deleted_at: null,
    updated_at: "2026-09-11T10:00:00.000Z",
  };
  const out = runProbe({
    target: "pullRemote",
    seed: [{ __table: "syncTombstones", entity: "habits", entityId: "h1", version: 5, updatedAt: "2026-09-11T09:00:00.000Z" }],
    rpcPlan: pullPage([remoteAtTombstone]),
  });
  assert.equal(out.result?.ignored, 1);
  assert.equal((out.tables.habits || []).length, 0, "no resurrection");
  assert.equal((out.tables.syncTombstones || []).length, 1, "tombstone preserved");
});

test("P5b: a strictly newer remote active record revives and clears the tombstone", () => {
  const remoteRevive = {
    entity: "habits",
    entity_id: "h1",
    payload: { ...habitV2, name: "احیا" },
    version: 6,
    deleted_at: null,
    updated_at: "2026-09-13T12:00:00.000Z",
  };
  const out = runProbe({
    target: "pullRemote",
    seed: [{ __table: "syncTombstones", entity: "habits", entityId: "h1", version: 5, updatedAt: "2026-09-11T09:00:00.000Z" }],
    rpcPlan: pullPage([remoteRevive]),
  });
  assert.equal(out.result?.applied, 1);
  assert.equal((out.tables.habits || []).find((r) => r.id === "h1")?.name, "احیا");
  assert.equal((out.tables.syncTombstones || []).length, 0, "tombstone cleared by the legitimate revive");
});
