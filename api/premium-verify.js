import { cors } from "../lib/cors.js";
import { requireUser } from "../lib/auth.js";
import { serviceDb, paystack } from "../lib/premium.js";
const json = (res, code, body) => res.status(code).json(body);
export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
  const user = await requireUser(req);
  if (!user) return json(res, 401, { error: "Please log in." });
  const reference = String(req.body?.reference || "").slice(0, 120);
  if (!reference) return json(res, 400, { error: "Payment reference is required." });
  try {
    const db = serviceDb();
    const { data: tx, error } = await db.from("mc_payment_transactions").select("*").eq("reference", reference).eq("user_id", user.id).maybeSingle();
    if (error || !tx) return json(res, 404, { error: "Payment reference not found." });
    const verified = await paystack(`/transaction/verify/${encodeURIComponent(reference)}`, null, "GET");
    if (verified.status !== "success" || Number(verified.amount) !== Number(tx.amount_kobo) || verified.currency !== "ZAR") return json(res, 402, { error: "Payment has not been confirmed." });
    const { data: settings, error: se } = await db.from("mc_premium_settings").select("premium_allowance").eq("id", true).single();
    if (se) throw se;
    const start = new Date(verified.paid_at || Date.now());
    const end = new Date(start); end.setUTCDate(end.getUTCDate() + (tx.plan === "annual" ? 365 : 30));
    const customerCode = verified.customer?.customer_code || null;
    const { error: upErr } = await db.from("mc_subscriptions").upsert({ user_id: user.id, status: "active", plan: tx.plan, current_period_start: start.toISOString(), current_period_end: end.toISOString(), paystack_customer_code: customerCode, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
    if (upErr) throw upErr;
    await db.from("mc_payment_transactions").update({ status: "success", verified_at: new Date().toISOString(), paystack_customer_code: customerCode }).eq("reference", reference);
    return json(res, 200, { active: true, plan: tx.plan, current_period_end: end.toISOString(), premium_allowance: settings.premium_allowance });
  } catch (e) { console.error("premium verify", e); return json(res, 500, { error: "Could not verify payment. Please try again." }); }
}
