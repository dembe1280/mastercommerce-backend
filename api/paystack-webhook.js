import crypto from "crypto";
import { serviceDb, paystack } from "../lib/premium.js";
export const config = { api: { bodyParser: false } };
async function rawBody(req) { const chunks = []; for await (const c of req) chunks.push(c); return Buffer.concat(chunks); }
export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).end();
  try {
    if (!process.env.PAYSTACK_SECRET_KEY) return res.status(503).end();
    const raw = await rawBody(req);
    const signature = req.headers["x-paystack-signature"] || "";
    const expected = crypto.createHmac("sha512", process.env.PAYSTACK_SECRET_KEY || "").update(raw).digest("hex");
    const supplied = Buffer.from(String(signature));
    const calculated = Buffer.from(expected);
    if (!signature || supplied.length !== calculated.length || !crypto.timingSafeEqual(supplied, calculated)) return res.status(401).end();
    const event = JSON.parse(raw.toString("utf8"));
    const db = serviceDb();
    const eventId = `${event.event}:${event.data?.id || event.data?.reference || event.data?.subscription_code || "unknown"}`;
    const { data: priorEvent } = await db.from("mc_paystack_events").select("event_id").eq("event_id", eventId).maybeSingle();
    if (priorEvent) return res.status(200).json({ received: true });
    if (event.event === "charge.success" && event.data?.reference) {
      const ref = String(event.data.reference);
      const { data: tx } = await db.from("mc_payment_transactions").select("*").eq("reference", ref).maybeSingle();
      if (tx) {
        const verified = await paystack(`/transaction/verify/${encodeURIComponent(ref)}`, null, "GET");
        if (verified.status === "success" && Number(verified.amount) === Number(tx.amount_kobo) && verified.currency === "ZAR") {
          const start = new Date(verified.paid_at || Date.now());
          const end = new Date(start); end.setUTCDate(end.getUTCDate() + (tx.plan === "annual" ? 365 : 30));
          await db.from("mc_subscriptions").upsert({ user_id: tx.user_id, status: "active", plan: tx.plan, current_period_start: start.toISOString(), current_period_end: end.toISOString(), paystack_customer_code: verified.customer?.customer_code || null, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
          await db.from("mc_payment_transactions").update({ status: "success", verified_at: new Date().toISOString() }).eq("reference", ref);
        }
      } else if (event.data?.customer?.customer_code) {
        const customer = event.data.customer.customer_code;
        const { data: sub } = await db.from("mc_subscriptions").select("user_id,plan,current_period_end").eq("paystack_customer_code", customer).maybeSingle();
        if (sub) {
          const end = new Date(Math.max(Date.now(), new Date(sub.current_period_end || Date.now()).getTime()));
          end.setUTCDate(end.getUTCDate() + (sub.plan === "annual" ? 365 : 30));
          await db.from("mc_subscriptions").update({ status: "active", current_period_start: new Date().toISOString(), current_period_end: end.toISOString(), updated_at: new Date().toISOString() }).eq("user_id", sub.user_id);
        }
      }
    } else if (event.event === "subscription.create") {
      const code = event.data?.subscription_code;
      const customer = event.data?.customer?.customer_code;
      if (code && customer) await db.from("mc_subscriptions").update({ paystack_subscription_code: code, paystack_email_token: event.data?.email_token || null, paystack_customer_code: customer, updated_at: new Date().toISOString() }).eq("paystack_customer_code", customer);
    } else if (event.event === "subscription.disable" || event.event === "subscription.not_renew") {
      const code = event.data?.subscription_code;
      if (code) await db.from("mc_subscriptions").update({ cancel_at_period_end: true, updated_at: new Date().toISOString() }).eq("paystack_subscription_code", code);
    }
    const { error: eventError } = await db.from("mc_paystack_events").insert({ event_id: eventId, event_type: event.event });
    if (eventError && eventError.code !== "23505") throw eventError;
    return res.status(200).json({ received: true });
  } catch (e) { console.error("Paystack webhook", e); return res.status(500).end(); }
}
