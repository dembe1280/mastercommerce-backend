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
      // Only payments that Mastercommerce itself started (a stored reference) can activate Premium.
      // Premium is manually renewed: no recurring charge or subscription event ever extends access.
      const ref = String(event.data.reference);
      const { data: tx } = await db.from("mc_payment_transactions").select("*").eq("reference", ref).maybeSingle();
      if (tx) {
        const verified = await paystack(`/transaction/verify/${encodeURIComponent(ref)}`, null, "GET");
        if (verified.status === "success" && Number(verified.amount) === Number(tx.amount_kobo) && verified.currency === "ZAR") {
          const { error: actError } = await db.rpc("mc_premium_activate", { p_reference: ref, p_customer: verified.customer?.customer_code || null });
          if (actError) throw actError;
        }
      }
    }
    const { error: eventError } = await db.from("mc_paystack_events").insert({ event_id: eventId, event_type: event.event });
    if (eventError && eventError.code !== "23505") throw eventError;
    return res.status(200).json({ received: true });
  } catch (e) { console.error("Paystack webhook", e); return res.status(500).end(); }
}
