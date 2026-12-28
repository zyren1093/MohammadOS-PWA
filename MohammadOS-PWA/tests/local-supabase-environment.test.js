import test from "node:test";
import assert from "node:assert/strict";
import {
  assertLocalSupabaseEnvironment,
  parseLocalSupabaseUrl,
} from "../src/config/localSupabaseEnvironment.js";

test("accepts an explicitly local Supabase URL", () => {
  const result = assertLocalSupabaseEnvironment({
    SUPABASE_ENVIRONMENT: "local",
    SUPABASE_URL: "http://127.0.0.1:54321",
  });

  assert.equal(result.environment, "local");
  assert.equal(result.url, "http://127.0.0.1:54321/");
});

test("accepts localhost and IPv6 loopback URLs", () => {
  assert.equal(parseLocalSupabaseUrl("http://localhost:54321").hostname, "localhost");
  assert.equal(parseLocalSupabaseUrl("http://[::1]:54321").hostname, "[::1]");
});

test("rejects a remote production URL even when local mode is requested", () => {
  assert.throws(
    () => assertLocalSupabaseEnvironment({
      SUPABASE_ENVIRONMENT: "local",
      SUPABASE_URL: "https://ybymuyiqasqmwhhaypzb.supabase.co",
    }),
    /loopback|local/i,
  );
});

test("rejects an unknown remote URL", () => {
  assert.throws(
    () => parseLocalSupabaseUrl("https://example.test"),
    /loopback|local/i,
  );
});

test("rejects missing or malformed environment identity", () => {
  assert.throws(
    () => assertLocalSupabaseEnvironment({
      SUPABASE_ENVIRONMENT: "local",
    }),
    /required/i,
  );
  assert.throws(
    () => assertLocalSupabaseEnvironment({
      SUPABASE_ENVIRONMENT: "local",
      SUPABASE_URL: "not-a-url",
    }),
    /valid URL/i,
  );
  assert.throws(
    () => assertLocalSupabaseEnvironment({
      SUPABASE_ENVIRONMENT: "production",
      SUPABASE_URL: "http://127.0.0.1:54321",
    }),
    /local/i,
  );
});

test("rejects conflicting URL sources instead of guessing", () => {
  assert.throws(
    () => assertLocalSupabaseEnvironment({
      SUPABASE_ENVIRONMENT: "local",
      SUPABASE_URL: "http://127.0.0.1:54321",
      VITE_SUPABASE_URL: "http://localhost:54321",
    }),
    /conflicting/i,
  );
});
