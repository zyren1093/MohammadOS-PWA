import { validateLegacyRecords } from "../domain/validation/importValidator.js";

/**
 * Canonical persistence boundary for the pre-authentication migration.
 * Every batch is validated again immediately before the single Dexie
 * transaction; callers cannot accidentally reintroduce a raw bulkPut path.
 */
export async function writeCanonicalLegacyBatch(database, batches) {
  if (!database || !batches || typeof batches !== "object" || Array.isArray(batches)) {
    throw new Error("Legacy migration batch must be an object.");
  }

  const prepared = [];
  for (const [tableName, records] of Object.entries(batches)) {
    if (!Array.isArray(records)) {
      throw new Error(`Legacy migration table ${tableName} must be an array.`);
    }
    const { valid, invalid } = validateLegacyRecords(tableName, records);
    if (invalid.length > 0) {
      throw new Error(`Legacy migration validation failed for ${tableName}.`);
    }
    if (valid.length === 0) continue;

    let table;
    try {
      table = database.table(tableName);
    } catch (error) {
      throw new Error(`Unknown canonical migration table: ${tableName}.`, { cause: error });
    }
    prepared.push({ tableName, table, records: valid });
  }

  if (prepared.length === 0) return 0;

  await database.transaction(
    "rw",
    prepared.map(({ table }) => table),
    async () => {
      for (const { table, records } of prepared) {
        await table.bulkPut(records);
      }
    }
  );

  return prepared.reduce((total, { records }) => total + records.length, 0);
}
