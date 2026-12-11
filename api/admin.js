import { createClient } from "@supabase/supabase-js";
import { requireUser } from "../lib/auth.js";
import { cors } from "../lib/cors.js";

const json = (res, status, body) => res.status(status).json(body);
const clean = (v, max = 200) => typeof v === "string" ? v.trim().slice(0, max) : "";

function clients() {
  const url = process.env.SUPABASE_URL;
  const anon = process.env.SUPABASE_ANON_KEY;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !anon || !service) throw new Error("Missing Supabase server configuration");
  return {
    read: createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } }),
    admin: createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } }),
  };
}

async function audit(db, actor, action, targetType, targetId, details = {}) {
  const { error } = await db.from("mc_admin_activity").insert({
    actor_id: actor, action, target_type: targetType, target_id: targetId ? String(targetId) : null, details,
  });
  if (error) console.error("admin audit insert failed", error.message);
}

export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
  const user = await requireUser(req);
  if (!user) return json(res, 401, { error: "Please log in." });

  let read, db;
  try {
    ({ read, admin: db } = clients());
    // Verify the admin flag using the caller-scoped anon client before using service privileges.
    const { data: profile, error: profileError } = await read.from("mc_profiles")
      .select("is_admin").eq("user_id", user.id).maybeSingle();
    if (profileError || profile?.is_admin !== true) return json(res, 403, { error: "Administrator access required." });

    const body = req.body || {};
    const action = clean(body.action, 60);
    let result;

    if (action === "stats") {
      const [users, reports, bugs, posts, usage] = await Promise.all([
        db.from("mc_profiles").select("user_id", { count: "exact", head: true }),
        db.from("mc_reports").select("id", { count: "exact", head: true }),
        db.from("mc_bugs").select("id", { count: "exact", head: true }).eq("done", false),
        db.from("mc_posts").select("id", { count: "exact", head: true }).eq("hidden", false),
        db.from("mc_usage").select("id", { count: "exact", head: true }).eq("ok", false),
      ]);
      const err = [users, reports, bugs, posts, usage].find(x => x.error)?.error;
      if (err) return json(res, 500, { error: err.message });
      result = { users: users.count || 0, reports: reports.count || 0, openBugs: bugs.count || 0, visiblePosts: posts.count || 0, failedRequests: usage.count || 0 };
    } else if (action === "users") {
      const q = clean(body.query, 100).toLowerCase();
      const [{ data: profiles, error }, { data: authUsers, error: authError }] = await Promise.all([
        db.from("mc_profiles").select("user_id,display_name,is_admin,is_blocked,created_at").order("created_at", { ascending: false }).limit(500),
        db.auth.admin.listUsers({ page: 1, perPage: 500 }),
      ]);
      if (error || authError) return json(res, 500, { error: (error || authError).message });
      const emails = new Map((authUsers?.users || []).map(u => [u.id, u.email || null]));
      const rows = (profiles || []).map(p => ({ ...p, email: emails.get(p.user_id) || null }));
      result = q ? rows.filter(p => `${p.display_name || ""} ${p.email || ""} ${p.user_id}`.toLowerCase().includes(q)) : rows;
    } else if (action === "rename_user") {
      const id = clean(body.user_id, 64), name = clean(body.display_name, 80);
      if (!id || !name) return json(res, 400, { error: "user_id and display_name are required." });
      const { error } = await db.from("mc_profiles").update({ display_name: name }).eq("user_id", id);
      if (error) return json(res, 400, { error: error.message });
      await audit(db, user.id, "user.rename", "user", id, { display_name: name }); result = { updated: true };
    } else if (action === "block_user") {
      const id = clean(body.user_id, 64), blocked = body.blocked;
      if (!id || typeof blocked !== "boolean") return json(res, 400, { error: "user_id and boolean blocked are required." });
      if (id === user.id && blocked) return json(res, 400, { error: "You cannot block your own administrator account." });
      const { error } = await db.from("mc_profiles").update({ is_blocked: blocked }).eq("user_id", id);
      if (error) return json(res, 400, { error: error.message });
      await audit(db, user.id, blocked ? "user.block" : "user.unblock", "user", id); result = { updated: true };
    } else if (action === "mute_user") {
      const id = clean(body.user_id, 64), muted = body.muted;
      if (!id || typeof muted !== "boolean") return json(res, 400, { error: "user_id and boolean muted are required." });
      if (id === user.id && muted) return json(res, 400, { error: "You cannot mute your own administrator account." });
      if (muted) {
        const until = body.until ? new Date(body.until).toISOString() : null;
        const { error } = await db.from("mc_user_mutes").upsert({ user_id: id, muted_by: user.id, reason: clean(body.reason, 500) || null, expires_at: until }, { onConflict: "user_id" });
        if (error) return json(res, 400, { error: error.message });
      } else {
        const { error } = await db.from("mc_user_mutes").delete().eq("user_id", id);
        if (error) return json(res, 400, { error: error.message });
      }
      await audit(db, user.id, muted ? "user.mute" : "user.unmute", "user", id); result = { updated: true };
    } else if (action === "reports") {
      const { data, error } = await db.from("mc_reports").select("*").order("created_at", { ascending: false }).limit(300);
      if (error) return json(res, 500, { error: error.message }); result = data;
    } else if (action === "review_report") {
      const id = Number(body.report_id), status = clean(body.status, 20);
      if (!Number.isSafeInteger(id) || !["reviewed", "dismissed", "actioned"].includes(status)) return json(res, 400, { error: "Invalid report_id or status." });
      const { error } = await db.from("mc_reports").update({ status, reviewed_at: new Date().toISOString(), reviewed_by: user.id }).eq("id", id);
      if (error) return json(res, 400, { error: error.message });
      await audit(db, user.id, `report.${status}`, "report", id); result = { updated: true };
    } else if (action === "moderate_content") {
      const type = clean(body.content_type, 10), id = Number(body.content_id), hidden = body.hidden;
      if (!["post", "reply"].includes(type) || !Number.isSafeInteger(id) || typeof hidden !== "boolean") return json(res, 400, { error: "Invalid content_type, content_id or hidden." });
      const table = type === "post" ? "mc_posts" : "mc_replies";
      const { error } = await db.from(table).update({ hidden }).eq("id", id);
      if (error) return json(res, 400, { error: error.message });
      await audit(db, user.id, hidden ? "content.hide" : "content.restore", type, id); result = { updated: true };
    } else if (action === "bugs") {
      const { data, error } = await db.from("mc_bugs").select("*").order("created_at", { ascending: false }).limit(300);
      if (error) return json(res, 500, { error: error.message }); result = data;
    } else if (action === "resolve_bug") {
      const id = Number(body.bug_id), done = body.done;
      if (!Number.isSafeInteger(id) || typeof done !== "boolean") return json(res, 400, { error: "Invalid bug_id or done." });
      const { error } = await db.from("mc_bugs").update({ done }).eq("id", id);
      if (error) return json(res, 400, { error: error.message });
      await audit(db, user.id, done ? "bug.resolve" : "bug.reopen", "bug", id); result = { updated: true };
    } else if (action === "errors") {
      const { data, error } = await db.from("mc_usage").select("id,at,device,subject,topic,source,ms,ok,err").eq("ok", false).order("at", { ascending: false }).limit(300);
      if (error) return json(res, 500, { error: error.message }); result = data;
    } else if (action === "questions") {
      const { data, error } = await db.from("mc_usage").select("subject,topic,source,at").order("at", { ascending: false }).limit(2000);
      if (error) return json(res, 500, { error: error.message });
      const counts = new Map();
      for (const row of data || []) { const key = clean(row.subject, 180) || clean(row.topic, 180) || "Uncategorised"; const v = counts.get(key) || { question: key, count: 0, latest_at: null }; v.count++; if (!v.latest_at || row.at > v.latest_at) v.latest_at = row.at; counts.set(key, v); }
      result = [...counts.values()].sort((a,b) => b.count - a.count).slice(0, 100);
    } else if (action === "activity") {
      const { data, error } = await db.from("mc_admin_activity").select("*").order("created_at", { ascending: false }).limit(300);
      if (error) return json(res, 500, { error: error.message }); result = data;
    } else {
      return json(res, 400, { error: "Unknown admin action." });
    }
    return json(res, 200, { data: result });
  } catch (e) {
    console.error("admin api error", e);
    return json(res, 500, { error: "Admin request failed. Check server configuration and database migration." });
  }
}
