import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

// Tune these to protect your Gemini budget.
const perMinute = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(8, "1 m"),
  prefix: "mc:min",
});
const perDay = new Ratelimit({
  redis,
  limiter: Ratelimit.fixedWindow(100, "1 d"),
  prefix: "mc:day",
});

export async function limit(userId) {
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
