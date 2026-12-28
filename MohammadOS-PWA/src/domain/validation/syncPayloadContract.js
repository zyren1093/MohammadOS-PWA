// src/domain/validation/syncPayloadContract.js
//
// Phase III: client-side mirror of the SERVER sync contract
// (public.sync_payload_violation in supabase/sync_schema.sql).
//
// Why this exists: the server is the authoritative validation boundary for
// synced records. Anything it accepted is contract-valid by definition, so a
// client that re-validates pulled records against the (stricter) file-import
// contract would permanently reject server-accepted data. This mirror
// enforces exactly the server's invariants so a compromised or misbehaving
// server response still fails closed, without diverging from it.
//
// KEEP IN SYNC with supabase/sync_schema.sql :: sync_payload_violation.
// Any change there must be mirrored here (and vice versa, with the SQL
// updated in the same change).

import { isDateKey } from "../../utils/schedule.js";

const SYNC_ENTITIES = new Set([
  "habits",
  "courses",
  "courseSessions",
  "fixedEvents",
  "schedules",
  "dayLogs",
  "gates",
  "lifeWheelScores",
]);

const MAX_PAYLOAD_BYTES = 262144; // 256 KiB, matches the SQL cap

function isCanonicalDate(value) {
  return typeof value === "string" && isDateKey(value);
}

function utf8ByteLength(value) {
  const text = JSON.stringify(value);
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).byteLength;
  }
  return text.length;
}

export function isSyncEntity(entity) {
  return SYNC_ENTITIES.has(entity);
}

/**
 * Returns null when the payload satisfies the server sync contract, or a
 * short violation reason string otherwise (mirrors sync_payload_violation).
 */
export function serverSyncPayloadViolation(entity, payload) {
  if (payload === null || payload === undefined) return null;

  if (typeof payload !== "object" || Array.isArray(payload)) {
    return "payload_not_object";
  }
  if (utf8ByteLength(payload) > MAX_PAYLOAD_BYTES) {
    return "payload_too_large";
  }
  if (!isSyncEntity(entity)) {
    return "unknown_entity";
  }

  const dateOf = (field) => payload[field];

  if (entity === "dayLogs" || entity === "courseSessions") {
    if (!isCanonicalDate(dateOf("date"))) return "invalid_date";
  }

  if (entity === "dayLogs") {
    if (payload.status !== undefined && payload.status !== null && !["active", "frozen"].includes(payload.status)) {
      return "invalid_status";
    }
    if (payload.year !== undefined && payload.year !== null) {
      if (typeof payload.year !== "number" || !/^\d{4}$/.test(String(payload.year))) {
        return "invalid_year";
      }
      if (String(payload.year) !== String(dateOf("date")).split("-")[0]) {
        return "invalid_year";
      }
    }
    if (payload.month !== undefined && payload.month !== null) {
      if (typeof payload.month !== "number" || !/^\d{1,2}$/.test(String(payload.month))) {
        return "invalid_month";
      }
      if (payload.month < 1 || payload.month > 12) return "invalid_month";
      if (payload.month !== Number(String(dateOf("date")).split("-")[1])) {
        return "invalid_month";
      }
    }
  }

  if (entity === "courseSessions" && payload.status !== "completed") {
    return "invalid_status";
  }

  if (entity === "habits") {
    if (payload.date !== undefined && !isCanonicalDate(payload.date)) return "invalid_date";
    if (payload.lastEmaDate !== undefined && payload.lastEmaDate !== null && !isCanonicalDate(payload.lastEmaDate)) {
      return "invalid_lastEmaDate";
    }
  }

  if (entity === "schedules") {
    for (const field of ["dateKey", "startDate", "endDate"]) {
      if (payload[field] !== undefined && payload[field] !== null && !isCanonicalDate(payload[field])) {
        return `invalid_${field}`;
      }
    }
  }

  if (entity === "gates" && payload.deadline !== undefined && payload.deadline !== null && !isCanonicalDate(payload.deadline)) {
    return "invalid_deadline";
  }

  if (entity === "lifeWheelScores") {
    for (const field of ["startDate", "endDate"]) {
      if (payload[field] !== undefined && payload[field] !== null && !isCanonicalDate(payload[field])) {
        return `invalid_${field}`;
      }
    }
    if (payload.year !== undefined) {
      if (payload.year === null || typeof payload.year !== "number" || !/^\d{4}$/.test(String(payload.year))) {
        return "invalid_year";
      }
      if (payload.startDate !== undefined && payload.startDate !== null && String(payload.year) !== String(payload.startDate).split("-")[0]) {
        return "invalid_year";
      }
    }
    if (payload.month !== undefined) {
      if (payload.month === null || typeof payload.month !== "number" || !/^\d{1,2}$/.test(String(payload.month))) {
        return "invalid_month";
      }
      if (payload.month < 1 || payload.month > 12) return "invalid_month";
      if (payload.startDate !== undefined && payload.startDate !== null && payload.month !== Number(String(payload.startDate).split("-")[1])) {
        return "invalid_month";
      }
    }
  }

  return null;
}
