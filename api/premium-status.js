import { cors } from "../lib/cors.js";
import { requireUser } from "../lib/auth.js";
import { serviceDb } from "../lib/premium.js";
export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  const user = await requireUser(req);
  if (!user) return res.status(401).json({ error: "Please log in." });
  try {
    const db = serviceDb();
    const [{ data: sub }, { data: settings }] = await Promise.all([
      db.from("mc_subscriptions").select("status,plan,current_period_start,current_period_end,paystack_subscription_code,cancel_at_period_end").eq("user_id", user.id).maybeSingle(),
      db.from("mc_premium_settings").select("free_allowance,premium_allowance,monthly_price_zar,annual_price_zar").eq("id", true).single(),
    ]);
    const active = sub?.status === "active" && new Date(sub.current_period_end) > new Date();
    const periodStart = active ? String(sub.current_period_start || new Date().toISOString()).slice(0, 10) : new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString().slice(0, 10);
    const { data: balance } = await db.from("mc_usage_balances").select("allowance,used,reserved,period_end").eq("user_id", user.id).eq("period_start", periodStart).maybeSingle();
    return res.status(200).json({ subscription: active ? sub : { status: "free", plan: null }, usage: balance || { allowance: active ? settings.premium_allowance : settings.free_allowance, used: 0, reserved: 0 }, premium: active, can_cancel: !!(active && sub?.paystack_subscription_code && !sub?.cancel_at_period_end), cancel_at_period_end: !!sub?.cancel_at_period_end, pricing: { monthly_zar: settings.monthly_price_zar / 100, annual_zar: settings.annual_price_zar / 100 } });
  } catch (e) { console.error("premium status", e); return res.status(500).json({ error: "Could not load subscription status." }); }
}
