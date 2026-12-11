import { cors } from "../lib/cors.js";
import { requireUser } from "../lib/auth.js";
import { serviceDb, paystack } from "../lib/premium.js";
export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  const user = await requireUser(req);
  if (!user) return res.status(401).json({ error: "Please log in." });
  try {
    const db = serviceDb();
    const { data: sub, error } = await db.from("mc_subscriptions").select("paystack_subscription_code,paystack_email_token,cancel_at_period_end").eq("user_id", user.id).maybeSingle();
    if (error || !sub?.paystack_subscription_code || !sub?.paystack_email_token) return res.status(400).json({ error: "This plan does not have a Paystack auto-renewal to cancel. It will expire at the end of its paid period." });
    if (sub.cancel_at_period_end) return res.status(200).json({ cancelled: true });
    await paystack("/subscription/disable", { code: sub.paystack_subscription_code, token: sub.paystack_email_token });
    await db.from("mc_subscriptions").update({ cancel_at_period_end: true, updated_at: new Date().toISOString() }).eq("user_id", user.id);
    return res.status(200).json({ cancelled: true, access_until_period_end: true });
  } catch (e) { console.error("premium cancellation", e); return res.status(500).json({ error: "Could not cancel renewal. Please try again." }); }
}
