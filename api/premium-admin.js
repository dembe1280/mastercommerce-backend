import { cors } from "../lib/cors.js";
import { requireUser } from "../lib/auth.js";
import { createClient } from "@supabase/supabase-js";
import { serviceDb } from "../lib/premium.js";
const json = (res, status, body) => res.status(status).json(body);
export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
  const user = await requireUser(req);
  if (!user) return json(res, 401, { error: "Please log in." });
  try {
    const db = serviceDb();
    const code = typeof req.body?.p_code === "string" ? req.body.p_code.slice(0, 500) : "";
    if (!code) return json(res, 403, { error: "Unlock /admin2 first." });
    const caller = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: req.headers.authorization || "" } },
    });
    const { data: checked, error: checkError } = await caller.rpc("mc_api_check", { p_code: code });
    if (checkError || checked !== "ok") return json(res, 403, { error: checked === "locked" ? "Too many attempts. Try again later." : "Owner passphrase rejected. Unlock /admin2 again." });
    const action = String(req.body?.action || "");
    if (action === "get") {
      const { data, error } = await db.from("mc_premium_settings").select("monthly_price_zar,annual_price_zar,free_allowance,premium_allowance,basic_cost,intermediate_cost,deep_cost").eq("id", true).single();
      if (error) throw error;
      return json(res, 200, { data });
    }
    if (action === "update") {
      const fields = ["monthly_price_zar", "annual_price_zar", "free_allowance", "premium_allowance", "basic_cost", "intermediate_cost", "deep_cost"];
      const values = {};
      for (const key of fields) {
        const n = Number(req.body?.values?.[key]);
        if (!Number.isSafeInteger(n) || n < 0 || (["basic_cost", "intermediate_cost", "deep_cost"].includes(key) && n < 1)) return json(res, 400, { error: `Invalid ${key}.` });
        values[key] = n;
      }
      values.updated_at = new Date().toISOString();
      const { error } = await db.from("mc_premium_settings").update(values).eq("id", true);
      if (error) throw error;
      await db.from("mc_admin_activity").insert({ actor_id: user.id, action: "premium.settings.update", target_type: "premium", target_id: "settings", details: values });
      return json(res, 200, { data: { updated: true } });
    }
    return json(res, 400, { error: "Unknown Premium admin action." });
  } catch (e) { console.error("premium admin", e); return json(res, 500, { error: "Could not update Premium settings." }); }
}
