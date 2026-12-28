const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

function getLocalHostName(url) {
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
}

export function parseLocalSupabaseUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
    throw new Error("Local Supabase URL is required.");
  }

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Local Supabase URL must be a valid URL.");
  }

  if (
    url.protocol !== "http:" ||
    !LOCAL_HOSTS.has(getLocalHostName(url)) ||
    url.username ||
    url.password
  ) {
    throw new Error("Supabase URL must use an HTTP loopback address for local mode.");
  }

  if (url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Local Supabase URL must identify the service root only.");
  }

  return url;
}

export function assertLocalSupabaseEnvironment(env = {}) {
  const environment = env.SUPABASE_ENVIRONMENT ?? env.VITE_SUPABASE_ENVIRONMENT;
  if (environment !== "local") {
    throw new Error('SUPABASE_ENVIRONMENT must be "local".');
  }

  const candidates = [env.SUPABASE_URL, env.VITE_SUPABASE_URL].filter(
    (value) => value !== undefined && value !== null && value !== "",
  );
  if (candidates.length === 0) {
    throw new Error("A local Supabase URL is required.");
  }

  const urls = candidates.map(parseLocalSupabaseUrl);
  const origins = new Set(urls.map((url) => url.origin));
  if (origins.size !== 1) {
    throw new Error("Conflicting local Supabase URL sources were provided.");
  }

  return {
    environment: "local",
    url: urls[0].href,
  };
}
