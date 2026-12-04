import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

const PER_MINUTE = Number(process.env.LIMIT_PER_MINUTE || 8);
const PER_DAY = Number(process.env.LIMIT_PER_DAY || 100);

const hasRedis = process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN;

let perMinute = null;
let perDay = null;

if (hasRedis) {
  const redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
  });
  // ephemeralCache lets a blocked user be rejected without any Redis call at all.
  perMinute = new Ratelimit({
    redis,
    limiter: Ratelimit.slidingWindow(PER_MINUTE, "1 m"),
    prefix: "mc:min",
    ephemeralCache: new Map(),
    analytics: false,
  });
  perDay = new Ratelimit({
    redis,
    limiter: Ratelimit.fixedWindow(PER_DAY, "1 d"),
    prefix: "mc:day",
    ephemeralCache: new Map(),
    analytics: false,
  });
}

// Fallback when Upstash is not set up: simple in-memory limiter.
const memory = new Map();
const MIN = 60_000;
const DAY = 86_400_000;

function memoryLimit(id) {
  const now = Date.now();
  const hits = (memory.get(id) || []).filter((t) => now - t < DAY);
  const lastMin = hits.filter((t) => now - t < MIN);

  if (lastMin.length >= PER_MINUTE) {
    return { ok: false, retryAfter: Math.ceil((lastMin[0] + MIN - now) / 1000), reason: "Too many requests. Slow down." };
  }
  if (hits.length >= PER_DAY) {
    return { ok: false, retryAfter: Math.ceil((hits[0] + DAY - now) / 1000), reason: "Daily limit reached. Try again tomorrow." };
  }
  hits.push(now);
  memory.set(id, hits);
  return { ok: true };
}

export async function limit(userId) {
  if (!hasRedis) return memoryLimit(userId);

  const min = await perMinute.limit(userId);
  if (!min.success) {
    return { ok: false, retryAfter: Math.max(1, Math.ceil((min.reset - Date.now()) / 1000)), reason: "Too many requests. Slow down." };
  }
  const day = await perDay.limit(userId);
  if (!day.success) {
    return { ok: false, retryAfter: Math.max(1, Math.ceil((day.reset - Date.now()) / 1000)), reason: "Daily limit reached. Try again tomorrow." };
  }
  return { ok: true };
}
