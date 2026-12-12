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
    if (verified.status === "failed" || verified.status === "abandoned") await db.from("mc_payment_transactions").update({ status: "failed" }).eq("reference", reference).neq("status", "success");
    if (verified.status !== "success" || Number(verified.amount) !== Number(tx.amount_kobo) || verified.currency !== "ZAR") return json(res, 402, { error: "Payment has not been confirmed." });
    const { data: act, error: actError } = await db.rpc("mc_premium_activate", { p_reference: reference, p_customer: verified.customer?.customer_code || null });
    if (actError || !act?.activated) throw actError || new Error("Activation failed.");
    return json(res, 200, { active: true, plan: tx.plan, current_period_end: act.current_period_end });
  } catch (e) { console.error("premium verify", e); return json(res, 500, { error: "Could not verify payment. Please try again." }); }
}
