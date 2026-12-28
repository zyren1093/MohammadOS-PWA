import { validateHabit } from "./habitValidator.js";
import { isDateKey } from "../../utils/schedule.js";
import { isSafeExternalUrl } from "../../utils/urlSecurity.js";
import { normalizeToDateKey } from "../../utils/date.js";

export const IMPORT_TABLES = Object.freeze([
  "dayLogs",
  "habits",
  "courses",
  "gates",
  "schedules",
  "courseSessions",
  "fixedEvents",
  "activeTimer",
  "drafts",
  "lifeWheelScores",
]);

const IMPORT_TABLE_SET = new Set(IMPORT_TABLES);
const TOP_LEVEL_METADATA = new Set([
  "app",
  "appName",
  "exportDate",
  "exportedAt",
  "range",
  "schemaVersion",
  "version",
]);

const VALID_SCHEDULE_MODES = new Set([
  "weekly_template",
  "dated_plan",
  "one_off_event",
]);
const VALID_DOMAINS = new Set([
  "learning",
  "fitness",
  "discipline",
  "work",
  "rest",
  "social",
  "general",
]);
// D1.10-H5: bounded structures. Rationale: a single day log cannot
// plausibly exceed a few dozen schedule blocks or habit entries, a gate has
// tens of criteria, and free-text notes are paragraphs — not documents.
// These caps stop pathological imports long before heavy processing.
const MAX_ENTRIES_PER_DAY_LOG = 500;
const MAX_BLOCKS_PER_SCHEDULE = 500;
const MAX_CRITERIA_PER_GATE = 200;
const MAX_ID_LIST_LENGTH = 500;
const MAX_NOTE_LENGTH = 20000;
const MAX_STRING_LENGTH = 20000;
const MAX_NESTING_DEPTH = 8;
const MAX_NESTED_ARRAY_LENGTH = 10000;
const MAX_SERIALIZED_PAYLOAD_BYTES = 5 * 1024 * 1024;

const VALID_SCHEDULE_BLOCK_TYPES = new Set([
  "course",
  "fixed",
  "habit",
  "break",
  "event",
  "flexible",
]);

const LIFE_WHEEL_DIMENSIONS = new Set([
  "career",
  "health",
  "learning",
  "discipline",
  "relationships",
  "recreation",
]);

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function typeName(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function serializedByteLength(value) {
  const serialized = JSON.stringify(value);
  if (typeof serialized !== "string") return 0;
  if (typeof TextEncoder === "function") return new TextEncoder().encode(serialized).length;
  return serialized.length;
}

function validateBoundedShape(value, store, record, field, errors, depth = 0, seen = new WeakSet()) {
  if (typeof value === "string") {
    if (value.length > MAX_STRING_LENGTH) {
      errors.push(errorMessage({
        store,
        record,
        field,
        reason: "value too long",
        expected: `at most ${MAX_STRING_LENGTH} characters`,
        actual: String(value.length),
      }));
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (depth >= MAX_NESTING_DEPTH) {
    errors.push(errorMessage({
      store,
      record,
      field,
      reason: "nested structure too deep",
      expected: `at most ${MAX_NESTING_DEPTH} levels`,
      actual: String(depth + 1),
    }));
    return;
  }
  if (seen.has(value)) {
    errors.push(errorMessage({
      store,
      record,
      field,
      reason: "cyclic structure is not allowed",
      expected: "JSON-compatible value",
      actual: "cycle",
    }));
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    if (value.length > MAX_NESTED_ARRAY_LENGTH) {
      errors.push(errorMessage({
        store,
        record,
        field,
        reason: "nested array too large",
        expected: `at most ${MAX_NESTED_ARRAY_LENGTH} items`,
        actual: String(value.length),
      }));
      seen.delete(value);
      return;
    }
    value.forEach((child, index) => validateBoundedShape(child, store, record, `${field}[${index}]`, errors, depth + 1, seen));
  } else {
    Object.entries(value).forEach(([key, child]) => {
      validateBoundedShape(child, store, record, field ? `${field}.${key}` : key, errors, depth + 1, seen);
    });
  }
  seen.delete(value);
}

function errorMessage({ store, record, field, reason, expected, actual }) {
  const location = store === "payload"
    ? `store=${store}`
    : `store=${store} record=${record}`;
  return [
    "Import validation failed:",
    location,
    field ? `field=${field}` : null,
    `reason=${reason}`,
    expected ? `expected=${expected}` : null,
    actual ? `actual=${actual}` : null,
  ].filter(Boolean).join(" ");
}

function requiredString(record, store, index, field, errors) {
  if (typeof record[field] !== "string" || record[field].trim() === "") {
    errors.push(errorMessage({
      store,
      record: index,
      field,
      reason: "required field missing or invalid",
      expected: "non-empty string",
      actual: typeName(record[field]),
    }));
  }
}

// D1.10-G: persisted temporal fields are canonical Civil Dates —
// isDateKey enforces both the YYYY-MM-DD shape and real calendar validity
// (2026-02-30 fails). Imported records are stored verbatim, so anything
// this validator accepts lands in the indexed date fields as-is.
function civilDateString(record, store, index, field, errors, { nullable = false } = {}) {
  const value = record[field];
  if (value === undefined || (nullable && value === null)) return;
  if (typeof value !== "string" || !isDateKey(value)) {
    errors.push(errorMessage({
      store,
      record: index,
      field,
      reason: "invalid civil date",
      expected: "YYYY-MM-DD calendar date",
      actual: typeName(value),
    }));
  }
}

function optionalValueType(value, store, index, field, expected, predicate, errors) {
  if (value !== undefined && !predicate(value)) {
    errors.push(errorMessage({
      store,
      record: index,
      field,
      reason: "invalid field type",
      expected,
      actual: typeName(value),
    }));
  }
}

function optionalType(record, store, index, field, expected, predicate, errors) {
  optionalValueType(record[field], store, index, field, expected, predicate, errors);
}

function optionalString(record, store, index, field, errors, { nullable = false } = {}) {
  optionalType(
    record,
    store,
    index,
    field,
    nullable ? "string or null" : "string",
    (value) => typeof value === "string" || (nullable && value === null),
    errors
  );
}

function optionalNumber(record, store, index, field, errors, { nullable = false } = {}) {
  optionalType(
    record,
    store,
    index,
    field,
    nullable ? "finite number or null" : "finite number",
    (value) => (typeof value === "number" && Number.isFinite(value)) || (nullable && value === null),
    errors
  );
}

function optionalInteger(record, store, index, field, errors, { nullable = false, min, max } = {}) {
  optionalType(
    record,
    store,
    index,
    field,
    nullable ? "integer or null" : "integer",
    (value) => {
      if (nullable && value === null) return true;
      if (typeof value !== "number" || !Number.isInteger(value)) return false;
      if (min !== undefined && value < min) return false;
      if (max !== undefined && value > max) return false;
      return true;
    },
    errors
  );
}

function optionalBoolean(record, store, index, field, errors, { nullable = false } = {}) {
  optionalType(
    record,
    store,
    index,
    field,
    nullable ? "boolean or null" : "boolean",
    (value) => typeof value === "boolean" || (nullable && value === null),
    errors
  );
}

function optionalArray(record, store, index, field, errors) {
  optionalType(record, store, index, field, "array", Array.isArray, errors);
}

function optionalObject(record, store, index, field, errors) {
  optionalType(record, store, index, field, "object", isObject, errors);
}

function validateId(record, store, index, errors) {
  requiredString(record, store, index, "id", errors);
}

function validateHabitRecord(record, store, index) {
  const errors = [];
  if (!isObject(record)) {
    return [errorMessage({
      store,
      record: index,
      reason: "record must be an object",
      expected: "object",
      actual: typeName(record),
    })];
  }

  validateId(record, store, index, errors);
  if (typeof record.name !== "string") {
    errors.push(errorMessage({
      store,
      record: index,
      field: "name",
      reason: "required field missing or invalid",
      expected: "non-empty string",
      actual: typeName(record.name),
    }));
  }
  if (typeof record.recurrence !== "object" || record.recurrence === null || Array.isArray(record.recurrence)) {
    errors.push(errorMessage({
      store,
      record: index,
      field: "recurrence",
      reason: "required field missing or invalid",
      expected: "object",
      actual: typeName(record.recurrence),
    }));
  }

  if (errors.length === 0) {
    const habitValidation = validateHabit(record);
    errors.push(...habitValidation.errors.map((reason) => errorMessage({
      store,
      record: index,
      field: "habit",
      reason,
    })));
  }

  optionalType(record, store, index, "domain", "known domain string", (value) => typeof value === "string" && VALID_DOMAINS.has(value), errors);
  optionalBoolean(record, store, index, "isCritical", errors);
  optionalBoolean(record, store, index, "done", errors);
  civilDateString(record, store, index, "date", errors);
  optionalString(record, store, index, "createdAt", errors);
  optionalString(record, store, index, "updatedAt", errors);
  optionalNumber(record, store, index, "habitStrength", errors);
  optionalNumber(record, store, index, "strengthBeforeToday", errors);
  civilDateString(record, store, index, "lastEmaDate", errors, { nullable: true });
  return errors;
}

function validateNestedBlocks(record, store, index, field, errors) {
  if (record[field] === undefined) return;
  if (!Array.isArray(record[field])) {
    errors.push(errorMessage({
      store,
      record: index,
      field,
      reason: "invalid nested structure",
      expected: "array",
      actual: typeName(record[field]),
    }));
    return;
  }
  record[field].forEach((block, blockIndex) => {
    if (!isObject(block)) {
      errors.push(errorMessage({
        store,
        record: index,
        field: `${field}[${blockIndex}]`,
        reason: "nested record must be an object",
        expected: "object",
        actual: typeName(block),
      }));
      return;
    }
    for (const blockField of ["title", "task", "type", "domain", "startTime", "endTime", "note", "urgencyLevel"]) {
      if (block[blockField] !== undefined && typeof block[blockField] !== "string") {
        errors.push(errorMessage({
          store,
          record: index,
          field: `${field}[${blockIndex}].${blockField}`,
          reason: "invalid nested field type",
          expected: "string",
          actual: typeName(block[blockField]),
        }));
      }
    }
    if (block.type !== undefined && (!VALID_SCHEDULE_BLOCK_TYPES.has(block.type))) {
      errors.push(errorMessage({
        store,
        record: index,
        field: `${field}[${blockIndex}].type`,
        reason: "invalid enum value",
        expected: "course | fixed | habit | break | event | flexible",
        actual: typeName(block.type),
      }));
    }
    if (block.domain !== undefined && (!VALID_DOMAINS.has(block.domain))) {
      errors.push(errorMessage({
        store,
        record: index,
        field: `${field}[${blockIndex}].domain`,
        reason: "invalid enum value",
        expected: "known domain",
        actual: typeName(block.domain),
      }));
    }
    if (block.isCritical !== undefined && typeof block.isCritical !== "boolean") {
      errors.push(errorMessage({
        store,
        record: index,
        field: `${field}[${blockIndex}].isCritical`,
        reason: "invalid nested field type",
        expected: "boolean",
        actual: typeName(block.isCritical),
      }));
    }
  });
}

function validateDayLogEntry(entry, store, index, entryIndex, errors) {
  if (!isObject(entry)) {
    errors.push(errorMessage({
      store,
      record: index,
      field: `entries[${entryIndex}]`,
      reason: "nested record must be an object",
      expected: "object",
      actual: typeName(entry),
    }));
    return;
  }
  for (const field of ["id", "refId", "title", "category", "domain", "plannedStart", "plannedEnd", "actualStart", "actualEnd", "note"]) {
    if (entry[field] !== undefined && typeof entry[field] !== "string" && entry[field] !== null) {
      errors.push(errorMessage({
        store,
        record: index,
        field: `entries[${entryIndex}].${field}`,
        reason: "invalid nested field type",
        expected: "string or null",
        actual: typeName(entry[field]),
      }));
    }
  }
  for (const field of ["done", "isCritical"]) {
    if (entry[field] !== undefined && typeof entry[field] !== "boolean") {
      errors.push(errorMessage({
        store,
        record: index,
        field: `entries[${entryIndex}].${field}`,
        reason: "invalid nested field type",
        expected: "boolean",
        actual: typeName(entry[field]),
      }));
    }
  }
}

function validateDayLogRecord(record, store, index) {
  const errors = [];
  if (!isObject(record)) {
    return [errorMessage({ store, record: index, reason: "record must be an object", expected: "object", actual: typeName(record) })];
  }
  if (!isDateKey(record.date)) {
    errors.push(errorMessage({ store, record: index, field: "date", reason: "required field missing or invalid", expected: "YYYY-MM-DD date", actual: typeName(record.date) }));
  }
  if (!Array.isArray(record.entries)) {
    errors.push(errorMessage({ store, record: index, field: "entries", reason: "required field missing or invalid", expected: "array", actual: typeName(record.entries) }));
  } else if (record.entries.length > MAX_ENTRIES_PER_DAY_LOG) {
    errors.push(errorMessage({ store, record: index, field: "entries", reason: "too many entries", expected: `at most ${MAX_ENTRIES_PER_DAY_LOG}`, actual: String(record.entries.length) }));
  } else {
    record.entries.forEach((entry, entryIndex) => validateDayLogEntry(entry, store, index, entryIndex, errors));
  }
  for (const field of ["journalNote", "slipNote", "moodNote"]) {
    optionalString(record, store, index, field, errors, { nullable: true });
    const value = record[field];
    if (typeof value === "string" && value.length > MAX_NOTE_LENGTH) {
      errors.push(errorMessage({ store, record: index, field, reason: "value too long", expected: `at most ${MAX_NOTE_LENGTH} characters`, actual: String(value.length) }));
    }
  }
  // D1.10-H3: closed UI-state enum — producers write only active/frozen and
  // every consumer branches on those two values. null stays legal (lazyMigrate
  // treats falsy status as "active" and repairs it).
  const statusValue = record.status;
  if (statusValue !== undefined && statusValue !== null && statusValue !== "active" && statusValue !== "frozen") {
    errors.push(errorMessage({ store, record: index, field: "status", reason: "invalid enum value", expected: "active | frozen", actual: typeName(statusValue) }));
  }
  for (const field of ["mood", "fullDayScore"]) optionalNumber(record, store, index, field, errors, { nullable: true });
  optionalInteger(record, store, index, "year", errors, { nullable: true, min: 1, max: 9999 });
  optionalInteger(record, store, index, "month", errors, { nullable: true, min: 1, max: 12 });
  optionalInteger(record, store, index, "week", errors, { nullable: true, min: 1, max: 53 });
  optionalInteger(record, store, index, "dayOfWeek", errors, { nullable: true, min: 0, max: 6 });
  // D1.10-G: the year/month hierarchy feeds where({year, month}) queries
  // (monthly logs, vitals, monthly review) and lazyMigrateDayLog only
  // backfills MISSING hierarchy — a wrong number stays wrong forever and
  // silently drops the day from month queries. Absent/null stays legal
  // (lazyMigrate treats it as missing and repairs it from the Civil Date).
  if (isDateKey(record.date)) {
    const [dateYear, dateMonth] = record.date.split("-").map(Number);
    if (record.year !== undefined && record.year !== null && record.year !== dateYear) {
      errors.push(errorMessage({ store, record: index, field: "year", reason: "hierarchy does not match date", expected: String(dateYear), actual: typeName(record.year) }));
    }
    if (record.month !== undefined && record.month !== null && record.month !== dateMonth) {
      errors.push(errorMessage({ store, record: index, field: "month", reason: "hierarchy does not match date", expected: String(dateMonth), actual: typeName(record.month) }));
    }
  }
  optionalBoolean(record, store, index, "fullDay", errors);
  optionalString(record, store, index, "createdAt", errors);
  optionalString(record, store, index, "updatedAt", errors);
  return errors;
}

function validateSimpleIdRecord(record, store, index) {
  if (!isObject(record)) return [errorMessage({ store, record: index, reason: "record must be an object", expected: "object", actual: typeName(record) })];
  const errors = [];
  validateId(record, store, index, errors);
  return errors;
}

function validateCourse(record, store, index) {
  const errors = validateSimpleIdRecord(record, store, index);
  if (!isObject(record)) return errors;
  requiredString(record, store, index, "name", errors);
  for (const field of ["instructor", "createdAt", "updatedAt"]) optionalString(record, store, index, field, errors);
  // D1.10-H4: course links are opened via window.open — only http/https may
  // enter the database (OWASP: allow-list, reject javascript:/data: schemes).
  if (record.link !== undefined && record.link !== null && record.link !== "" && !isSafeExternalUrl(record.link)) {
    errors.push(errorMessage({ store, record: index, field: "link", reason: "unsafe or non-http(s) URL", expected: "http:// or https:// URL", actual: typeName(record.link) }));
  }
  for (const field of ["totalEpisodes", "currentEpisode"]) optionalInteger(record, store, index, field, errors, { min: 0 });
  optionalBoolean(record, store, index, "isCritical", errors);
  return errors;
}

function validateCourseSession(record, store, index) {
  const errors = validateSimpleIdRecord(record, store, index);
  if (!isObject(record)) return errors;
  for (const field of ["courseId", "date", "createdAt"]) requiredString(record, store, index, field, errors);
  // D1.10-H3: closed enum — CourseRepository only ever writes "completed".
  if (record.status !== "completed") {
    errors.push(errorMessage({ store, record: index, field: "status", reason: "invalid enum value", expected: "completed", actual: typeName(record.status) }));
  }
  // D1.10-G: session.date is an indexed CIVIL_DATE (CourseRepository writes
  // getPolicyTodayKey()); a non-canonical value corrupts the date index.
  civilDateString(record, store, index, "date", errors);
  optionalInteger(record, store, index, "episodeNumber", errors, { min: 1 });
  optionalString(record, store, index, "note", errors);
  return errors;
}

function validateFixedEvent(record, store, index) {
  const errors = validateSimpleIdRecord(record, store, index);
  if (!isObject(record)) return errors;
  for (const field of ["dayOfWeek", "title", "startTime", "endTime"]) requiredString(record, store, index, field, errors);
  return errors;
}

function validateSchedule(record, store, index) {
  const errors = validateSimpleIdRecord(record, store, index);
  if (!isObject(record)) return errors;
  requiredString(record, store, index, "dayOfWeek", errors);
  if (!Array.isArray(record.schedule)) {
    errors.push(errorMessage({ store, record: index, field: "schedule", reason: "required field missing or invalid", expected: "array", actual: typeName(record.schedule) }));
  } else if (record.schedule.length > MAX_BLOCKS_PER_SCHEDULE) {
    errors.push(errorMessage({ store, record: index, field: "schedule", reason: "too many blocks", expected: `at most ${MAX_BLOCKS_PER_SCHEDULE}`, actual: String(record.schedule.length) }));
  } else {
    validateNestedBlocks(record, store, index, "schedule", errors);
  }
  if (record.scheduleMode !== undefined && (typeof record.scheduleMode !== "string" || !VALID_SCHEDULE_MODES.has(record.scheduleMode))) {
    errors.push(errorMessage({ store, record: index, field: "scheduleMode", reason: "invalid value", expected: "known schedule mode", actual: typeName(record.scheduleMode) }));
  }
  // D1.10-G: the schedule date fields are indexed and feed
  // getDateRangeInclusive; a non-canonical value corrupts the range logic.
  civilDateString(record, store, index, "dateKey", errors, { nullable: true });
  civilDateString(record, store, index, "startDate", errors, { nullable: true });
  civilDateString(record, store, index, "endDate", errors, { nullable: true });
  optionalString(record, store, index, "planId", errors, { nullable: true });
  for (const field of ["createdAt", "updatedAt"]) optionalString(record, store, index, field, errors);
  return errors;
}

function validateGate(record, store, index) {
  const errors = validateSimpleIdRecord(record, store, index);
  if (!isObject(record)) return errors;
  requiredString(record, store, index, "title", errors);
  for (const field of ["description", "constraintNote", "deadlineNote"]) optionalString(record, store, index, field, errors, { nullable: true });
  // D1.10-H4: evidence links are rendered as clickable anchors.
  civilDateString(record, store, index, "deadline", errors, { nullable: true });
  if (record.evidenceLink !== undefined && record.evidenceLink !== null && record.evidenceLink !== "" && !isSafeExternalUrl(record.evidenceLink)) {
    errors.push(errorMessage({ store, record: index, field: "evidenceLink", reason: "unsafe or non-http(s) URL", expected: "http:// or https:// URL", actual: typeName(record.evidenceLink) }));
  }
  for (const field of ["dependsOn", "criteria", "linkedRefIds"]) optionalArray(record, store, index, field, errors);
  if (Array.isArray(record.dependsOn)) {
    record.dependsOn.forEach((value, valueIndex) => {
      if (typeof value !== "string") {
        errors.push(errorMessage({ store, record: index, field: `dependsOn[${valueIndex}]`, reason: "invalid nested field type", expected: "string", actual: typeName(value) }));
      }
    });
  }
  if (Array.isArray(record.linkedRefIds) && record.linkedRefIds.length > MAX_ID_LIST_LENGTH) {
    errors.push(errorMessage({ store, record: index, field: "linkedRefIds", reason: "too many entries", expected: `at most ${MAX_ID_LIST_LENGTH}`, actual: String(record.linkedRefIds.length) }));
  } else if (Array.isArray(record.linkedRefIds)) {
    record.linkedRefIds.forEach((value, valueIndex) => {
      if (typeof value !== "string") {
        errors.push(errorMessage({ store, record: index, field: `linkedRefIds[${valueIndex}]`, reason: "invalid nested field type", expected: "string", actual: typeName(value) }));
      }
    });
  }
  if (Array.isArray(record.criteria) && record.criteria.length > MAX_CRITERIA_PER_GATE) {
    errors.push(errorMessage({ store, record: index, field: "criteria", reason: "too many criteria", expected: `at most ${MAX_CRITERIA_PER_GATE}`, actual: String(record.criteria.length) }));
  } else if (Array.isArray(record.criteria)) {
    record.criteria.forEach((criterion, criterionIndex) => {
      if (!isObject(criterion)) {
        errors.push(errorMessage({ store, record: index, field: `criteria[${criterionIndex}]`, reason: "nested record must be an object", expected: "object", actual: typeName(criterion) }));
        return;
      }
      for (const field of ["id", "text", "assessmentResult", "evidenceLink"]) {
        optionalValueType(criterion[field], store, index, `criteria[${criterionIndex}].${field}`, "string or null", (value) => typeof value === "string" || value === null, errors);
      }
      optionalValueType(criterion.done, store, index, `criteria[${criterionIndex}].done`, "boolean", (value) => typeof value === "boolean", errors);
      optionalValueType(criterion.estimatedHours, store, index, `criteria[${criterionIndex}].estimatedHours`, "finite number or null", (value) => (typeof value === "number" && Number.isFinite(value)) || value === null, errors);
      optionalValueType(criterion.priority, store, index, `criteria[${criterionIndex}].priority`, "finite number", (value) => typeof value === "number" && Number.isFinite(value), errors);
    });
  }
  optionalInteger(record, store, index, "order", errors, { min: 0 });
  optionalNumber(record, store, index, "progress", errors);
  if (record.progress !== undefined && (record.progress < 0 || record.progress > 100)) {
    errors.push(errorMessage({ store, record: index, field: "progress", reason: "value out of range", expected: "0-100", actual: String(record.progress) }));
  }
  return errors;
}

function validateActiveTimer(record, store, index) {
  const errors = validateSimpleIdRecord(record, store, index);
  if (!isObject(record)) return errors;
  for (const field of ["taskRefId", "dayLogDate"]) requiredString(record, store, index, field, errors);
  civilDateString(record, store, index, "dayLogDate", errors);
  optionalNumber(record, store, index, "startTime", errors, { nullable: true });
  optionalNumber(record, store, index, "accumulatedTime", errors);
  for (const field of ["startTime", "accumulatedTime"]) {
    if (typeof record[field] === "number" && record[field] < 0) {
      errors.push(errorMessage({ store, record: index, field, reason: "value out of range", expected: "non-negative finite number", actual: String(record[field]) }));
    }
  }
  optionalBoolean(record, store, index, "isRunning", errors);
  for (const field of ["createdAt", "updatedAt"]) optionalString(record, store, index, field, errors);
  return errors;
}

function validateDraft(record, store, index) {
  const errors = [];
  if (!isObject(record)) return [errorMessage({ store, record: index, reason: "record must be an object", expected: "object", actual: typeName(record) })];
  if (typeof record.key !== "string" || record.key.trim() === "") {
    errors.push(errorMessage({ store, record: index, field: "key", reason: "required field missing or invalid", expected: "non-empty string", actual: typeName(record.key) }));
  }
  optionalArray(record, store, index, "blocks", errors);
  optionalObject(record, store, index, "course", errors);
  optionalString(record, store, index, "timestamp", errors);
  return errors;
}

function validateLifeWheelScore(record, store, index) {
  const errors = validateSimpleIdRecord(record, store, index);
  if (!isObject(record)) return errors;
  requiredString(record, store, index, "periodKey", errors);
  if (!isObject(record.scores)) {
    errors.push(errorMessage({ store, record: index, field: "scores", reason: "required field missing or invalid", expected: "object", actual: typeName(record.scores) }));
  } else {
    for (const [dimension, value] of Object.entries(record.scores)) {
      if (LIFE_WHEEL_DIMENSIONS.has(dimension) && value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
        errors.push(errorMessage({ store, record: index, field: `scores.${dimension}`, reason: "invalid nested field type", expected: "finite number or null", actual: typeName(value) }));
      }
    }
  }
  civilDateString(record, store, index, "startDate", errors);
  civilDateString(record, store, index, "endDate", errors);
  optionalString(record, store, index, "updatedAt", errors);
  // D1.10-G: year/month are indexed hierarchy fields. The app producer
  // always writes finite integers (never null), so imported nulls are
  // corruption, and the values must agree with startDate when both exist.
  for (const field of ["year", "month"]) {
    const value = record[field];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value)) {
      errors.push(errorMessage({ store, record: index, field, reason: "invalid hierarchy value", expected: "integer", actual: typeName(value) }));
    }
  }
  if (record.month !== undefined && Number.isInteger(record.month) && !(record.month >= 1 && record.month <= 12)) {
    errors.push(errorMessage({ store, record: index, field: "month", reason: "month out of range", expected: "1-12", actual: typeName(record.month) }));
  }
  if (isDateKey(record.startDate) && Number.isInteger(record.year) && Number.isInteger(record.month)) {
    const [startDateYear, startDateMonth] = record.startDate.split("-").map(Number);
    if (record.year !== startDateYear) {
      errors.push(errorMessage({ store, record: index, field: "year", reason: "hierarchy does not match startDate", expected: String(startDateYear), actual: typeName(record.year) }));
    }
    if (record.month !== startDateMonth) {
      errors.push(errorMessage({ store, record: index, field: "month", reason: "hierarchy does not match startDate", expected: String(startDateMonth), actual: typeName(record.month) }));
    }
  }
  optionalInteger(record, store, index, "week", errors, { nullable: true, min: 1, max: 53 });
  return errors;
}

const RECORD_VALIDATORS = {
  dayLogs: validateDayLogRecord,
  habits: validateHabitRecord,
  courses: validateCourse,
  gates: validateGate,
  schedules: validateSchedule,
  courseSessions: validateCourseSession,
  fixedEvents: validateFixedEvent,
  activeTimer: validateActiveTimer,
  drafts: validateDraft,
  lifeWheelScores: validateLifeWheelScore,
};

function validateTopLevelMetadata(payload, errors) {
  for (const field of ["app", "appName", "exportDate", "exportedAt", "range", "version"]) {
    if (payload[field] !== undefined && typeof payload[field] !== "string") {
      errors.push(errorMessage({ store: "payload", field, reason: "invalid metadata type", expected: "string", actual: typeName(payload[field]) }));
    }
  }
  if (payload.schemaVersion !== undefined && (typeof payload.schemaVersion !== "number" || !Number.isFinite(payload.schemaVersion))) {
    errors.push(errorMessage({ store: "payload", field: "schemaVersion", reason: "invalid metadata type", expected: "finite number", actual: typeName(payload.schemaVersion) }));
  }
}

// D1.10-H1: legacy rows are UNTRUSTED. READ → NORMALIZE → VALIDATE.
// Returns { prepared, skipped } where prepared rows are canonical-contract
// candidates and skipped rows could not be normalized into the contract.
// D1.10-H2: the canonical numeric hierarchy invariant — finite integers,
// month 1..12. Single source of truth for migration guards and lazy repair.
export function legacyHierarchyIsValid(year, month) {
  return Number.isInteger(year) && Number.isInteger(month) && month >= 1 && month <= 12;
}
const LEGACY_HIERARCHY_VALID = legacyHierarchyIsValid;

export function prepareLegacyRecords(tableName, rows, { getHierarchyFields }) {
  const prepared = [];
  let skipped = 0;
  for (const source of rows) {
    if (!source || typeof source !== "object") { skipped += 1; continue; }
    const row = { ...source };

    if (tableName === "dayLogs") {
      row.date = normalizeToDateKey(row.date);
      if (!row.date) { skipped += 1; continue; }
      const hierarchy = getHierarchyFields(row.date);
      if (LEGACY_HIERARCHY_VALID(hierarchy.year, hierarchy.month)) Object.assign(row, hierarchy);
      if (!Array.isArray(row.entries)) row.entries = [];
      if (!row.status) row.status = "active";
    } else if (tableName === "habits") {
      if (row.date !== undefined && row.date !== null) {
        const date = normalizeToDateKey(row.date);
        if (!date) { skipped += 1; continue; }
        row.date = date;
      }
      if (row.lastEmaDate !== undefined && row.lastEmaDate !== null) {
        row.lastEmaDate = normalizeToDateKey(row.lastEmaDate);
      }
      if (!row.recurrence || typeof row.recurrence !== "object" || Array.isArray(row.recurrence)) {
        row.recurrence = { type: "daily" };
      } else {
        if (!row.recurrence.type) row.recurrence.type = "daily";
        if (row.recurrence.type === "weekly" && !Array.isArray(row.recurrence.days)) row.recurrence.days = [];
      }
      if (!row.domain) row.domain = "general";
    } else if (tableName === "courseSessions") {
      const date = normalizeToDateKey(row.date);
      if (!date) { skipped += 1; continue; }
      row.date = date;
    } else if (tableName === "schedules") {
      if (!row.scheduleMode) {
        row.scheduleMode = /^\d{4}-\d{2}-\d{2}$/.test(row.dayOfWeek) ? "one_off_event" : "weekly_template";
      }
      if (row.scheduleMode !== "weekly_template" && !row.dateKey) {
        row.dateKey = /^\d{4}-\d{2}-\d{2}$/.test(row.dayOfWeek) ? row.dayOfWeek : null;
      }
      let rejected = false;
      for (const field of ["dateKey", "startDate", "endDate"]) {
        if (row[field]) {
          const date = normalizeToDateKey(row[field]);
          if (!date) { rejected = true; break; }
          row[field] = date;
        }
      }
      if (rejected) { skipped += 1; continue; }
    } else if (tableName === "gates") {
      if (row.deadline) row.deadline = normalizeToDateKey(row.deadline);
    } else if (tableName === "lifeWheelScores") {
      let rejected = false;
      for (const field of ["startDate", "endDate"]) {
        if (row[field]) {
          const date = normalizeToDateKey(row[field]);
          if (!date) { rejected = true; break; }
          row[field] = date;
        }
      }
      if (rejected) { skipped += 1; continue; }
    } else if (tableName === "activeTimer") {
      const date = normalizeToDateKey(row.dayLogDate);
      if (!date) { skipped += 1; continue; }
      row.dayLogDate = date;
    }
    prepared.push(row);
  }
  return { prepared, skipped };
}

// D1.10-H1: single canonical per-table validator, reused by the legacy
// data migration so the legacy path can never drift from the import
// contract. Returns the valid rows plus the indexes that were rejected.
export function validateLegacyRecords(tableName, records) {
  const validator = RECORD_VALIDATORS[tableName];
  if (!validator) return { valid: [], invalid: records.map((_, index) => index) };
  const valid = [];
  const invalid = [];
  records.forEach((record, index) => {
    const errors = validator(record, tableName, index);
    validateBoundedShape(record, tableName, index, "$", errors);
    if (errors.length === 0) valid.push(record);
    else invalid.push(index);
  });
  return { valid, invalid };
}

export function validateImportPayload(payload) {
  const errors = [];
  if (!isObject(payload)) {
    throw new Error(errorMessage({ store: "payload", reason: "top-level payload must be an object", expected: "object", actual: typeName(payload) }));
  }

  try {
    const payloadBytes = serializedByteLength(payload);
    if (payloadBytes > MAX_SERIALIZED_PAYLOAD_BYTES) {
      errors.push(errorMessage({
        store: "payload",
        field: "$",
        reason: "serialized payload too large",
        expected: `at most ${MAX_SERIALIZED_PAYLOAD_BYTES} bytes`,
        actual: String(payloadBytes),
      }));
    }
  } catch {
    errors.push(errorMessage({
      store: "payload",
      field: "$",
      reason: "payload must be JSON-compatible",
      expected: "acyclic JSON-compatible object",
      actual: "serialization failed",
    }));
  }

  const tables = isObject(payload.tables) ? payload.tables : payload;
  if (payload.tables !== undefined && !isObject(payload.tables)) {
    throw new Error(errorMessage({ store: "payload", field: "tables", reason: "invalid wrapper", expected: "object", actual: typeName(payload.tables) }));
  }
  validateTopLevelMetadata(payload, errors);

  const wrapperUnknownKeys = payload.tables === undefined
    ? []
    : Object.keys(payload).filter((key) => key !== "tables" && !TOP_LEVEL_METADATA.has(key));
  if (wrapperUnknownKeys.length > 0) {
    errors.push(errorMessage({ store: "payload", field: wrapperUnknownKeys[0], reason: "unknown top-level field", expected: "known metadata or tables", actual: "unknown key" }));
  }

  const tableKeys = Object.keys(tables);
  const unknownKeys = tableKeys.filter((key) => !IMPORT_TABLE_SET.has(key));
  if (tables === payload) {
    unknownKeys.splice(0, unknownKeys.length, ...unknownKeys.filter((key) => !TOP_LEVEL_METADATA.has(key)));
  }
  if (unknownKeys.length > 0) {
    errors.push(errorMessage({ store: "payload", field: unknownKeys[0], reason: "unknown import store", expected: "known import store", actual: "unknown key" }));
  }

  const knownKeys = tableKeys.filter((key) => IMPORT_TABLE_SET.has(key));
  if (knownKeys.length === 0) {
    errors.push(errorMessage({ store: "payload", reason: "no import tables found", expected: "at least one known store", actual: "none" }));
  }

  for (const tableName of knownKeys) {
    const records = tables[tableName];
    if (!Array.isArray(records)) {
      errors.push(errorMessage({ store: tableName, field: tableName, reason: "table must be an array", expected: "array", actual: typeName(records) }));
      continue;
    }
    if (records.length > 10000) {
      errors.push(errorMessage({ store: tableName, field: tableName, reason: "table exceeds record limit", expected: "at most 10000 records", actual: "too many records" }));
      continue;
    }
    for (let index = 0; index < records.length; index += 1) {
      const recordErrors = RECORD_VALIDATORS[tableName](records[index], tableName, index);
      validateBoundedShape(records[index], tableName, index, "$", recordErrors);
      errors.push(...recordErrors);
    }
  }

  if (errors.length > 0) throw new Error(errors.join("\n"));
  return tables;
}
