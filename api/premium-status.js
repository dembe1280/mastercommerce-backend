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
    // Premium state and the Free 5-hour window are both worked out inside the database, on its own clock.
    const [{ data: st, error: stError }, { data: settings, error: settingsError }] = await Promise.all([
      db.rpc("mc_free_status", { p_user: user.id }),
      db.from("mc_premium_settings").select("monthly_price_zar,annual_price_zar").eq("id", true).single(),
    ]);
    if (stError) throw stError;
    if (settingsError) throw settingsError;
    res.setHeader("Cache-Control", "no-store");
    const pricing = { monthly_zar: settings.monthly_price_zar / 100, annual_zar: settings.annual_price_zar / 100 };
    if (st.premium) {
      return res.status(200).json({
        premium: true,
        subscription: { status: "active", plan: st.plan, current_period_start: st.period_start, current_period_end: st.period_end },
        usage: null, unlimited: true, seconds_until_expiry: st.seconds_until_expiry,
        can_cancel: false, cancel_at_period_end: false, pricing,
      });
    }
    return res.status(200).json({
      premium: false,
      subscription: { status: "free", plan: null },
      usage: { allowance: st.limit, used: st.used, remaining: st.remaining, period_end: st.reset_at, seconds_until_reset: st.seconds_until_reset },
      unlimited: false, can_cancel: false, cancel_at_period_end: false, pricing,
    });
  } catch (e) { console.error("premium status", e); return res.status(500).json({ error: "Could not load subscription status." }); }
}
