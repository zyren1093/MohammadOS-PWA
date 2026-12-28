import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { writeCanonicalLegacyBatch } from "../src/db/legacyMigrationAdapter.js";

function versionBlock(databaseSource, version) {
  const start = databaseSource.indexOf(`db.version(${version}).stores(`);
  assert.ok(start !== -1, `db.version(${version}) must exist`);
  const openBrace = databaseSource.indexOf("{", start);
  let depth = 0;
  for (let index = openBrace; index < databaseSource.length; index++) {
    if (databaseSource[index] === "{") depth += 1;
    if (databaseSource[index] === "}") {
      depth -= 1;
      if (depth === 0) return databaseSource.slice(openBrace, index + 1);
    }
  }
  assert.fail(`db.version(${version}) stores block is unterminated`);
}

test("v25 restores the dayLogs [year+month+status] compound index as a forward-only migration", () => {
  const source = readFileSync(
    new URL("../src/db/database.js", import.meta.url),
    "utf8"
  );

  // DayLogRepository.freezeDay() queries where({year, month, status}) — Dexie
  // throws a SchemaError when the exact compound index is missing, so the
  // current schema must carry it again (v22 dropped it unintentionally).
  assert.match(
    versionBlock(source, 25),
    /dayLogs:[^}]*\[year\+month\+status\]/,
    "v25 dayLogs schema must include [year+month+status]"
  );
  assert.match(
    versionBlock(source, 25),
    /dayLogs:[^}]*\[year\+month\]/,
    "v25 must keep the existing [year+month] index"
  );

  // v22..v24 stay untouched: historical migrations are never rewritten.
  assert.doesNotMatch(
    versionBlock(source, 24),
    /\[year\+month\+status\]/,
    "v24 must remain exactly as shipped"
  );
});

function makeFakeDatabase({ failTable } = {}) {
  const state = new Map();
  const tables = new Map();

  for (const tableName of ["dayLogs", "courses", "gates"]) {
    const table = {
      async bulkPut(records) {
        if (tableName === failTable) throw new Error(`injected ${tableName} failure`);
        const tableState = state.get(tableName) || new Map();
        for (const record of records) {
          const key = record.id ?? record.date ?? record.key;
          tableState.set(key, structuredClone(record));
        }
        state.set(tableName, tableState);
      },
    };
    tables.set(tableName, table);
  }

  return {
    table(name) {
      const table = tables.get(name);
      if (!table) throw new Error(`unknown table ${name}`);
      return table;
    },
    async transaction(_mode, transactionTables, callback) {
      const snapshot = new Map(
        [...state.entries()].map(([name, rows]) => [name, new Map(rows)])
      );
      try {
        return await callback();
      } catch (error) {
        state.clear();
        for (const [name, rows] of snapshot) state.set(name, rows);
        throw error;
      }
    },
    count(tableName) {
      return state.get(tableName)?.size || 0;
    },
    get(tableName, key) {
      return state.get(tableName)?.get(key);
    },
  };
}

const validBatches = {
  dayLogs: [{ date: "2026-09-12", entries: [], year: 2026, month: 9, status: "active" }],
  courses: [{ id: "course-1", name: "دوره", link: "" }],
};

test("legacy adapter validates, writes atomically, and is idempotent by key", async () => {
  const database = makeFakeDatabase();
  assert.equal(await writeCanonicalLegacyBatch(database, validBatches), 2);
  assert.equal(await writeCanonicalLegacyBatch(database, validBatches), 2);
  assert.equal(database.count("dayLogs"), 1);
  assert.equal(database.count("courses"), 1);
  assert.equal(database.get("dayLogs", "2026-09-12").year, 2026);
});

test("legacy adapter rejects unknown tables and invalid rows before any write", async () => {
  const database = makeFakeDatabase();
  await assert.rejects(
    () => writeCanonicalLegacyBatch(database, { events: [{ id: "e1" }] }),
    /validation failed/
  );
  assert.equal(database.count("dayLogs"), 0);
  assert.equal(database.count("courses"), 0);
});

test("legacy adapter rolls back all writes when a later table fails", async () => {
  const database = makeFakeDatabase({ failTable: "gates" });
  await assert.rejects(
    () => writeCanonicalLegacyBatch(database, {
      dayLogs: validBatches.dayLogs,
      gates: [{ id: "gate-1", title: "هدف" }],
    }),
    /injected gates failure/
  );
  assert.equal(database.count("dayLogs"), 0);
  assert.equal(database.count("gates"), 0);
});
