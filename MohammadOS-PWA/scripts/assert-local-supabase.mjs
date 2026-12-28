import { assertLocalSupabaseEnvironment } from "../src/config/localSupabaseEnvironment.js";

try {
  const { url } = assertLocalSupabaseEnvironment(process.env);
  console.log(`Local Supabase environment accepted: ${url}`);
} catch (error) {
  console.error(`Local Supabase environment rejected: ${error.message}`);
  process.exitCode = 1;
}
