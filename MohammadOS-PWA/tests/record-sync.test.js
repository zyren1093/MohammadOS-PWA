// D1.10-H — RecordSync behavioral tests (§17-§36 of the PRE-SYNC protocol).
//
// The REAL RecordSyncService and the REAL SyncOutbox run against an
// in-memory Dexie-compatible stub and a DETERMINISTIC FAKE SYNC SERVER
// (globalThis.__FAKE) that can simulate: success, network errors, HTTP-class
// errors, validation failures, malformed and partial responses.
// No real network is used.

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

const TMP = mkdtempSync(path.join(tmpdir(), "h-recordsync-"));

const HOOKS_SOURCE = `
const STUBS = {
  "src/db/database.js": \`
    globalThis.__RS = { tables: {} };
    const tables = globalThis.__RS.tables;
    const keyOf = (name, row) => {
      if (name === "syncTombstones") return row.entity + "|" + row.entityId;
      return row.date ?? row.opId ?? row.key ?? row.id;
    };
    const bucket = (name) => (tables[name] || (tables[name] = []));
    const makeTable = (name) => ({
      clear: async () => { tables[name] = []; },
      bulkPut: async (rows) => { for (const r of rows) await makeTable(name).put(r); },
      put: async (row) => {
        const arr = bucket(name);
        const key = keyOf(name, row);
        const idx = arr.findIndex((r) => keyOf(name, r) === key);
        if (idx >= 0) arr[idx] = row; else arr.push(row);
        return key;
      },
      add: async (row) => { bucket(name).push(row); return row.id; },
      get: async (key) => {
        if (Array.isArray(key)) return bucket(name).find((r) => r.entity === key[0] && r.entityId === key[1]);
        return bucket(name).find((r) => keyOf(name, r) === key);
      },
      delete: async (key) => {
        const arr = bucket(name);
        const idx = Array.isArray(key)
          ? arr.findIndex((r) => r.entity === key[0] && r.entityId === key[1])
          : arr.findIndex((r) => keyOf(name, r) === key);
        if (idx >= 0) arr.splice(idx, 1);
      },
      bulkDelete: async (keys) => { for (const k of keys) await makeTable(name).delete(k); },
      count: async () => bucket(name).length,
      toArray: async () => bucket(name).slice(),
      where: (field) => {
        const putRow = (row) => makeTable(name).put(row);
        let matched = bucket(name).slice();
        const chain = {
          equals: (keys) => {
            if (Array.isArray(keys)) matched = matched.filter((r) => r.entity === keys[0] && r.entityId === keys[1]);
            else matched = matched.filter((r) => r[field] === keys);
            return chain;
          },
          filter: (fn) => { matched = matched.filter(fn); return chain; },
          anyOf: (keys) => {
            const set = new Set(keys);
            matched = matched.filter((r) => set.has(r[field]));
            return chain;
          },
          modify: async (fn) => {
            for (const row of matched) { fn(row); await putRow(row); }
            return matched.length;
          },
          first: async () => matched[0] ?? undefined,
          toArray: async () => matched.slice(),
          delete: async () => {
            const keys = new Set(matched.map((r) => keyOf(name, r)));
            tables[name] = bucket(name).filter((r) => !keys.has(keyOf(name, r)));
          },
        };
        return chain;
      },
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
      rpc: async (name, args) => {
        const handler = globalThis.__FAKE?.rpc?.[name];
        if (typeof handler === "function") return handler(args);
        if (handler && typeof handler === "object" && ("data" in handler || "error" in handler)) return handler;
        return { data: null, error: null };
      },
    };
  \`,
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

const PROBE_SOURCE = `
import { register } from "node:module";
import { readFileSync } from "node:fs";
register(new URL("./hooks.mjs", import.meta.url));

const scenario = JSON.parse(readFileSync(process.argv[2], "utf8"));

// ── fake sync server (§18): deterministic, scriptable ──
globalThis.__FAKE = { rpc: scenario.rpc ?? {} };

const { RecordSyncService } = await import(${JSON.stringify(p("src/sync/RecordSyncService.js"))});
const { enqueueMutation } = await import(${JSON.stringify(p("src/sync/SyncOutbox.js"))});

if (scenario.seedOutbox) {
  for (const mutation of scenario.seedOutbox) await enqueueMutation(mutation);
  // createMutation regenerates opIds — map the scenario's symbolic op ids
  // ("op-1", "op-a", ...) onto the real outbox opIds so the fake server can
  // acknowledge them.
  const realOpIds = (globalThis.__RS.tables.syncOutbox || []).map((m) => m.opId);
  const remap = (value) => {
    if (value === "op-1") return realOpIds[0] ?? value;
    if (value === "op-a") return realOpIds[0] ?? value;
    if (value === "op-b") return realOpIds[1] ?? value;
    if (value === "op-c") return realOpIds[2] ?? value;
    if (Array.isArray(value)) return value.map(remap);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, remap(v)]));
    }
    return value;
  };
  // remap must also update the already-installed fake server handlers
  globalThis.__FAKE.rpc = scenario.rpc = remap(scenario.rpc ?? {});
}
if (scenario.seedDayLogs) globalThis.__RS.tables.dayLogs = scenario.seedDayLogs.slice();
if (scenario.seedTombstones) globalThis.__RS.tables.syncTombstones = scenario.seedTombstones.slice();
if (scenario.offline) {
  // Node < 21 has no global navigator; Node 21+ has a non-configurable one.
  try { delete globalThis.navigator; } catch {}
  Object.defineProperty(globalThis, "navigator", {
    value: { onLine: false },
    configurable: true,
    writable: true,
  });
}

const result = { actions: [] };
for (const action of scenario.actions ?? []) {
  try {
    if (action.call === "pushPending") result.actions.push({ call: "pushPending", out: await RecordSyncService.pushPending("user-1") });
    else if (action.call === "pullRemote") result.actions.push({ call: "pullRemote", out: await RecordSyncService.pullRemote("user-1") });
    else if (action.call === "resolveConflict") {
      const opId = action.opId === "op-1" ? (globalThis.__RS.tables.syncOutbox || [])[0]?.opId : action.opId;
      result.actions.push({ call: "resolveConflict", out: await RecordSyncService.resolveConflict(opId, action.choice) });
    }
    else if (action.call === "getConflicts") result.actions.push({ call: "getConflicts", out: await RecordSyncService.getConflicts() });
  } catch (error) {
    result.actions.push({ call: action.call, threw: String(error.message).slice(0, 100) });
  }
}
result.outbox = (globalThis.__RS.tables.syncOutbox || []).map((m) => ({ opId: m.opId, status: m.status }));
result.dayLogs = (globalThis.__RS.tables.dayLogs || []).slice();
result.tombstones = (globalThis.__RS.tables.syncTombstones || []).slice();
process.stdout.write(JSON.stringify(result));
`;

writeFileSync(path.join(TMP, "hooks.mjs"), HOOKS_SOURCE);
writeFileSync(path.join(TMP, "record-probe.mjs"), PROBE_SOURCE);

function runRecordProbe(scenario) {
  const file = path.join(TMP, "record-scenario.json");
  writeFileSync(file, JSON.stringify(scenario));
  return JSON.parse(
    execFileSync(process.execPath, [path.join(TMP, "record-probe.mjs"), file], { encoding: "utf8" })
  );
}

const UPSERT_MUTATION = {
  opId: "op-1",
  entity: "dayLogs",
  entityId: "2026-09-12",
  operation: "upsert",
  payload: { date: "2026-09-12", entries: [], status: "active", year: 2026, month: 9 },
  createdAt: "2026-09-12T10:00:00.000Z",
};

const okRpc = (accepted, conflicts = []) => ({
  rpc: {
    get_sync_record_status: { data: { seeded: true, state: "seeded" }, error: null },
    apply_sync_mutations: { data: { accepted, conflicts }, error: null },
    pull_sync_records: { data: { records: [], hasMore: false, nextCursor: null }, error: null },
  },
});

// ── §17/§29: ack + outbox completion ──

test("pushPending: accepted mutation is acked, version stamped, and removed from the outbox", () => {
  const out = runRecordProbe({
    seedOutbox: [UPSERT_MUTATION],
    seedDayLogs: [{ date: "2026-09-12", entries: [], status: "active", year: 2026, month: 9 }],
    rpc: okRpc([{ opId: "op-1", entity: "dayLogs", entityId: "2026-09-12", version: 3 }]).rpc,
    actions: [{ call: "pushPending" }],
  });
  assert.equal(out.actions[0].out.status, "synced");
  assert.equal(out.dayLogs[0].syncVersion, 3, "ack must stamp the accepted version locally");
  assert.equal(out.outbox.length, 0, "acked mutations leave the outbox");
});

// ── §19/§29: replay / duplicate operation ID ──

test("replayed operation id (server dedupe) resolves to the same final state, no duplicate", () => {
  const replay = runRecordProbe({
    seedOutbox: [UPSERT_MUTATION],
    seedDayLogs: [{ date: "2026-09-12", entries: [], status: "active", year: 2026, month: 9 }],
    rpc: okRpc([
      { opId: "op-1", entity: "dayLogs", entityId: "2026-09-12", version: 3 },
      { opId: "op-1", entity: "dayLogs", entityId: "2026-09-12", version: 3 },
    ]).rpc,
    actions: [{ call: "pushPending" }],
  });
  assert.equal(replay.actions[0].out.status, "synced");
  assert.equal(replay.dayLogs.length, 1, "no duplicate record");
  assert.equal(replay.dayLogs[0].syncVersion, 3, "same final state");
});

// ── §35: partial batch response ──

test("partial server response: accepted handled, conflict flagged, silent-missing retried", () => {
  const out = runRecordProbe({
    seedOutbox: [
      { ...UPSERT_MUTATION, opId: "op-a" },
      { ...UPSERT_MUTATION, opId: "op-b", entityId: "2026-09-13", payload: { date: "2026-09-13", entries: [] } },
      { ...UPSERT_MUTATION, opId: "op-c", entityId: "2026-09-14", payload: { date: "2026-09-14", entries: [] } },
    ],
    seedDayLogs: [
      { date: "2026-09-12", entries: [], status: "active" },
      { date: "2026-09-13", entries: [], status: "active" },
      { date: "2026-09-14", entries: [], status: "active" },
    ],
    rpc: okRpc(
      [{ opId: "op-a", entity: "dayLogs", entityId: "2026-09-12", version: 2 }],
      [{ opId: "op-b", entity: "dayLogs", entityId: "2026-09-13", reason: "sync_conflict" }]
    ).rpc,
    actions: [{ call: "pushPending" }],
  });
  assert.equal(out.actions[0].out.status, "conflict");
  assert.deepEqual(out.outbox.map((m) => m.status).sort(), ["conflict", "failed"],
    "accepted leaves the outbox; conflict is flagged; the unacknowledged id is retried");
  const byDate = Object.fromEntries(out.dayLogs.map((r) => [r.date, r]));
  assert.equal(byDate["2026-09-12"].syncVersion, 2, "accepted version stamped");
  assert.equal(byDate["2026-09-13"].syncVersion, undefined, "conflicted row untouched");
  assert.equal(byDate["2026-09-14"].syncVersion, undefined, "unacknowledged row untouched");
});

// ── §20/§21: failure classification + backoff, no hot loop, nothing lost ──

test("server failure keeps every pending mutation and schedules a bounded backoff", () => {
  const out = runRecordProbe({
    seedOutbox: [{ ...UPSERT_MUTATION, opId: "op-1" }],
    rpc: {
      get_sync_record_status: { data: { seeded: true }, error: null },
      apply_sync_mutations: { data: null, error: { code: "500", message: "internal error" } },
    },
    actions: [{ call: "pushPending" }],
  });
  assert.equal(out.actions[0].out.status, "failed");
  assert.equal(out.outbox.length, 1, "failed mutations stay in the outbox");
  assert.ok(out.actions[0].out.retryAt, "a bounded retry time is scheduled");
  assert.equal(out.dayLogs.length, 0);
});

// ── §24/§26: tombstone + resurrection ──

test("pulled delete removes the local record and records a tombstone", () => {
  const out = runRecordProbe({
    seedDayLogs: [{ date: "2026-09-12", entries: [], status: "active", year: 2026, month: 9, syncVersion: 1 }],
    rpc: {
      get_sync_record_status: { data: { seeded: true }, error: null },
      pull_sync_records: {
        data: { records: [{ entity: "dayLogs", entity_id: "2026-09-12", version: 5, deleted_at: "2026-09-13T00:00:00Z" }], hasMore: false },
        error: null,
      },
    },
    actions: [{ call: "pullRemote" }],
  });
  assert.equal(out.actions[0].out.status, "pulled");
  assert.equal(out.dayLogs.length, 0, "deleted record must be removed");
  assert.equal(out.tombstones.length, 1);
  assert.equal(out.tombstones[0].version, 5);
});

test("stale remote record cannot resurrect or downgrade a newer local record", () => {
  const out = runRecordProbe({
    seedDayLogs: [{ date: "2026-09-12", entries: [], status: "active", year: 2026, month: 9, syncVersion: 4 }],
    rpc: {
      get_sync_record_status: { data: { seeded: true }, error: null },
      pull_sync_records: {
        data: { records: [{ entity: "dayLogs", entity_id: "2026-09-12", version: 2, payload: { date: "2026-09-12", stale: true } }], hasMore: false },
        error: null,
      },
    },
    actions: [{ call: "pullRemote" }],
  });
  assert.equal(out.actions[0].out.status, "idle");
  assert.equal(out.dayLogs[0].stale, undefined, "stale payload must not be applied");
  assert.equal(out.dayLogs[0].syncVersion, 4, "local newer version preserved");
});

test("pull of a deleted record does not resurrect a tombstoned entity", () => {
  const out = runRecordProbe({
    seedDayLogs: [],
    seedTombstones: [{ entity: "dayLogs", entityId: "2026-09-12", version: 5 }],
    rpc: {
      get_sync_record_status: { data: { seeded: true }, error: null },
      pull_sync_records: {
        data: { records: [{ entity: "dayLogs", entity_id: "2026-09-12", version: 2, payload: { date: "2026-09-12" } }], hasMore: false },
        error: null,
      },
    },
    actions: [{ call: "pullRemote" }],
  });
  // stale version (2 <= tombstone 5) must be ignored — no resurrection
  assert.equal(out.actions[0].out.status, "idle");
  assert.equal(out.dayLogs.length, 0, "deleted entity must not resurrect from a stale remote row");
});

// ── pending local change vs incoming remote → explicit conflict, never overwrite ──

test("incoming remote colliding with a pending local mutation is flagged, never overwritten", () => {
  const out = runRecordProbe({
    seedOutbox: [UPSERT_MUTATION],
    seedDayLogs: [{ date: "2026-09-12", entries: [], status: "active", year: 2026, month: 9 }],
    rpc: {
      get_sync_record_status: { data: { seeded: true }, error: null },
      pull_sync_records: {
        data: { records: [{ entity: "dayLogs", entity_id: "2026-09-12", version: 7, payload: { date: "2026-09-12", remote: true } }], hasMore: false },
        error: null,
      },
    },
    actions: [{ call: "pullRemote" }, { call: "getConflicts" }],
  });
  assert.equal(out.actions[0].out.status, "conflict");
  assert.equal(out.dayLogs[0].remote, undefined, "remote must not overwrite a pending local change");
  assert.equal(out.actions[1].out.length >= 1, true, "conflict is surfaced for explicit resolution");
});

test("conflict resolution rejects a server-contract-invalid cloud payload", () => {
  const out = runRecordProbe({
    seedOutbox: [UPSERT_MUTATION],
    seedDayLogs: [{ date: "2026-09-12", entries: [], status: "active", year: 2026, month: 9 }],
    rpc: {
      get_sync_record_status: { data: { seeded: true }, error: null },
      pull_sync_records: {
        data: {
          records: [{
            entity: "dayLogs",
            entity_id: "2026-09-12",
            version: 7,
            payload: { date: "2026-09-12", status: "not-a-server-status" },
          }],
          hasMore: false,
        },
        error: null,
      },
    },
    actions: [{ call: "pullRemote" }, { call: "resolveConflict", opId: "op-1", choice: "cloud" }],
  });
  assert.equal(out.actions[0].out.status, "conflict");
  assert.ok(out.actions[1].threw, "invalid cloud payload must fail closed during conflict resolution");
  assert.equal(out.actions[1].out, undefined, "resolution must not claim success");
  assert.equal(out.dayLogs[0].status, "active", "invalid cloud payload must not overwrite local data");
  assert.equal(out.outbox[0].status, "conflict", "the conflict must remain available for an explicit safe choice");
});

// ── §36: malformed server response must not crash or corrupt ──

test("malformed pull response is surfaced as conflicts without crashing", () => {
  const out = runRecordProbe({
    rpc: {
      get_sync_record_status: { data: { seeded: true }, error: null },
      pull_sync_records: {
        data: { records: [null, "garbage", { nonsense: true }, { entity: "nope", entity_id: "x", version: 1 }], hasMore: false },
        error: null,
      },
    },
    actions: [{ call: "pullRemote" }],
  });
  assert.equal(out.actions[0].out.threw, undefined, "must not throw");
  assert.equal(out.actions[0].out.applied, 0, "nothing invalid may be applied");
});

// ── §11 tie/newer semantics: the exact version contract for tombstones ──
// Contract (from applyPulledRecords): effective = max(localRow.syncVersion,
// tombstone.version); remote.version <= effective → IGNORED (stale/tie),
// remote.version > effective → APPLIED (a genuinely newer remote record
// legitimately supersedes the delete and clears the tombstone).

test("tie version (pulled v5 vs tombstone v5): record stays deleted (<= contract)", () => {
  const out = runRecordProbe({
    seedTombstones: [{ entity: "dayLogs", entityId: "2026-09-12", version: 5 }],
    rpc: {
      get_sync_record_status: { data: { seeded: true }, error: null },
      pull_sync_records: {
        data: { records: [{ entity: "dayLogs", entity_id: "2026-09-12", version: 5, payload: { date: "2026-09-12" } }], hasMore: false },
        error: null,
      },
    },
    actions: [{ call: "pullRemote" }],
  });
  assert.equal(out.actions[0].out.status, "idle", "tie must be ignored, not applied");
  assert.equal(out.dayLogs.length, 0, "tie must not resurrect");
});

test("newer remote (v6 vs tombstone v5) applies and clears the tombstone — documented revive-by-newer-version contract", () => {
  const out = runRecordProbe({
    seedTombstones: [{ entity: "dayLogs", entityId: "2026-09-12", version: 5 }],
    rpc: {
      get_sync_record_status: { data: { seeded: true }, error: null },
      pull_sync_records: {
        data: { records: [{ entity: "dayLogs", entity_id: "2026-09-12", version: 6, payload: { date: "2026-09-12", revived: true } }], hasMore: false },
        error: null,
      },
    },
    actions: [{ call: "pullRemote" }],
  });
  assert.equal(out.actions[0].out.status, "pulled", "a genuinely newer remote record applies");
  assert.equal(out.dayLogs.length, 1);
  assert.equal(out.dayLogs[0].syncVersion, 6);
  assert.equal(out.tombstones.length, 0, "tombstone cleared by the newer upsert");
});

test("remote record OLDER than the tombstone (v3 vs tombstone v5) is ignored even with no local row", () => {
  // This is the case that kills a 'local-row-only' implementation: the local
  // row is absent (so localVersion = 0) but the tombstone remembers v5.
  const out = runRecordProbe({
    seedTombstones: [{ entity: "dayLogs", entityId: "2026-09-12", version: 5 }],
    rpc: {
      get_sync_record_status: { data: { seeded: true }, error: null },
      pull_sync_records: {
        data: { records: [{ entity: "dayLogs", entity_id: "2026-09-12", version: 3, payload: { date: "2026-09-12" } }], hasMore: false },
        error: null,
      },
    },
    actions: [{ call: "pullRemote" }],
  });
  assert.equal(out.actions[0].out.status, "idle");
  assert.equal(out.dayLogs.length, 0, "tombstone (not the absent local row) must gate this pull");
});

// ── §18: failure injection — offline never touches the network ──

test("offline state never touches the network", () => {
  const out = runRecordProbe({
    offline: true,
    seedOutbox: [UPSERT_MUTATION],
    actions: [{ call: "pushPending" }, { call: "pullRemote" }],
  });
  assert.equal(out.actions[0].out.status, "offline");
  assert.equal(out.actions[1].out.status, "offline");
});
