import { createClient } from "@supabase/supabase-js";

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// A verified token is remembered for a short time, so a chat session does not pay
// a network round trip to Supabase on every single message.
const CACHE_MS = 60_000;
const MAX_CACHE = 500;
const cache = new Map(); // token -> { user, until }
const inflight = new Map(); // token -> Promise (de-duplicates parallel checks)

function jwtExpiryMs(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

async function verify(token) {
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) return null;
    return { id: data.user.id, email: data.user.email };
  } catch {
    return null;
  }
}

// Verifies the Supabase access token sent by the browser. Returns { id, email } or null.
export async function requireUser(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return null;

  const now = Date.now();
  const hit = cache.get(token);
  if (hit && hit.until > now) return hit.user;
  if (hit) cache.delete(token);

  if (inflight.has(token)) return inflight.get(token);
  const p = verify(token)
    .then((user) => {
      if (user) {
        const exp = jwtExpiryMs(token);
        const until = Math.min(now + CACHE_MS, exp || now + CACHE_MS);
        if (until > Date.now()) {
          if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
          cache.set(token, { user, until });
        }
      }
      return user;
    })
    .finally(() => inflight.delete(token));
  inflight.set(token, p);
  return p;
}
