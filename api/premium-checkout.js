import crypto from "node:crypto";
import { cors } from "../lib/cors.js";
import { requireUser } from "../lib/auth.js";
import { serviceDb, paystack } from "../lib/premium.js";
const json = (res, code, body) => res.status(code).json(body);
export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
  const user = await requireUser(req);
  if (!user) return json(res, 401, { error: "Please log in." });
  const plan = req.body?.plan === "annual" ? "annual" : req.body?.plan === "monthly" ? "monthly" : null;
  if (!plan) return json(res, 400, { error: "Choose a monthly or annual plan." });
  try {
    const db = serviceDb();
    const [{ data: auth }, { data: settings, error: settingsError }] = await Promise.all([
      db.auth.admin.getUserById(user.id), db.from("mc_premium_settings").select("monthly_price_zar,annual_price_zar").eq("id", true).single(),
    ]);
    if (settingsError || !auth?.user?.email) throw new Error("Could not load your account or subscription pricing.");
    const amount = plan === "annual" ? settings.annual_price_zar : settings.monthly_price_zar;
    if (!Number.isInteger(amount) || amount <= 0) throw new Error("This plan is not currently available.");
    const reference = `mc_${user.id.replace(/-/g, "").slice(0, 12)}_${crypto.randomUUID().replace(/-/g, "")}`;
    const payload = { email: auth.user.email, amount: amount, currency: "ZAR", reference,
      callback_url: `${(process.env.PAYSTACK_CALLBACK_URL || "https://mastercommerce.site").replace(/\/+$/, "")}/?premium=verify&reference=${encodeURIComponent(reference)}`,
      metadata: { user_id: user.id, plan, custom_fields: [{ display_name: "Mastercommerce plan", variable_name: "plan", value: plan }] } };
    const planCode = plan === "annual" ? process.env.PAYSTACK_ANNUAL_PLAN_CODE : process.env.PAYSTACK_MONTHLY_PLAN_CODE;
    if (planCode) payload.plan = planCode;
    const { error: insertError } = await db.from("mc_payment_transactions").insert({ user_id: user.id, reference, plan, amount_kobo: amount, currency: "ZAR", status: "initialized" });
    if (insertError) throw insertError;
    try {
      const checkout = await paystack("/transaction/initialize", payload);
      return json(res, 200, { authorization_url: checkout.authorization_url, reference, plan, amount_zar: amount / 100, recurring: !!planCode });
    } catch (paymentError) {
      await db.from("mc_payment_transactions").update({ status: "failed" }).eq("reference", reference);
      throw paymentError;
    }
  } catch (e) { console.error("premium checkout", e); return json(res, 500, { error: e.message || "Could not start checkout." }); }
}
