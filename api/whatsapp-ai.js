// New file: api/whatsapp-ai.js
// Called ONLY by the Mastercommerce WhatsApp bot (Supabase function "whatsapp-webhook").
// It uses the same AI keys and models already set in Vercel, so no key is ever stored in the database or the frontend.
// It is protected by a shared secret (WA_BRIDGE_SECRET). It does not change /api/chat in any way.

const GROQ_KEY = process.env.GROQ_API_KEY || "";
const GROQ_MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-120b";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const GEMINI_FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || "gemini-3.1-flash-lite";
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models/";
const MAX_OUTPUT = 2048;
const TIMEOUT_MS = 45_000;

const bad = (res, code, msg) => res.status(code).json({ error: msg });

function sameSecret(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Same personality table the website uses (mc_bot_personality, row 1). Optional: if it fails, we carry on without it.
async function personalityText() {
  try {
    const { serviceDb } = await import("../lib/premium.js");
    const { data } = await serviceDb()
      .from("mc_bot_personality").select("personality, enabled").eq("id", 1)
      .abortSignal(AbortSignal.timeout(2000)).maybeSingle();
    return data?.enabled ? String(data.personality || "").trim().slice(0, 4000) : "";
  } catch (e) {
    console.error("personality load failed", e?.message || e);
    return "";
  }
}

async function askGroq(system, messages, signal) {
  const payload = {
    model: GROQ_MODEL,
    messages: [{ role: "system", content: system }, ...messages],
    temperature: 0.2,
    max_completion_tokens: MAX_OUTPUT,
    reasoning_effort: "low",
  };
  let r = await fetch(GROQ_URL, { method: "POST", signal, headers: { "Content-Type": "application/json", Authorization: `Bearer ${GROQ_KEY}` }, body: JSON.stringify(payload) });
  if (r.status === 400) { // some models do not accept reasoning_effort
    delete payload.reasoning_effort;
    r = await fetch(GROQ_URL, { method: "POST", signal, headers: { "Content-Type": "application/json", Authorization: `Bearer ${GROQ_KEY}` }, body: JSON.stringify(payload) });
  }
  if (!r.ok) { console.error("groq error", r.status, (await r.text().catch(() => "")).slice(0, 300)); return { status: r.status }; }
  const j = await r.json();
  return { text: String(j.choices?.[0]?.message?.content || "") };
}

async function askGemini(system, messages, signal) {
  const contents = messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
  let status = 502;
  for (const model of [GEMINI_MODEL, GEMINI_FALLBACK_MODEL]) {
    const r = await fetch(`${GEMINI_BASE}${encodeURIComponent(model)}:generateContent`, {
      method: "POST", signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig: { maxOutputTokens: MAX_OUTPUT, temperature: 0.2 } }),
    });
    if (r.ok) {
      const j = await r.json();
      const text = (j.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
      return { text };
    }
    status = r.status;
    console.error("gemini error", model, r.status, (await r.text().catch(() => "")).slice(0, 300));
    if (!(r.status === 429 || r.status >= 500)) break;
  }
  return { status };
}

export default async function handler(req, res) {
  if (req.method !== "POST") return bad(res, 405, "Method not allowed");
  if (!sameSecret(String(req.headers["x-wa-secret"] || ""), process.env.WA_BRIDGE_SECRET || "")) return bad(res, 401, "Unauthorized");

  const body = req.body || {};
  const system = typeof body.system === "string" ? body.system.slice(0, 20000) : "";
  const messages = Array.isArray(body.messages) ? body.messages.slice(-20) : [];
  const okShape = messages.length > 0 &&
    messages.every((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.length > 0 && m.content.length <= 16000) &&
    messages[messages.length - 1].role === "user";
  if (!system || !okShape) return bad(res, 400, "Invalid request");

  const p = await personalityText();
  const fullSystem = p
    ? `${system}\n\nPERSONALITY (this overrides any earlier instruction about tone, greetings or closing lines. It does not change accuracy, calculation layout, table layout or a requested length):\n${p}`
    : system;

  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const order = [];
  if (GROQ_KEY) order.push("groq");
  if (process.env.GEMINI_API_KEY) order.push("gemini");
  if (!order.length) return bad(res, 500, "No AI provider configured");

  let lastStatus = 502;
  for (const kind of order) {
    try {
      const out = kind === "groq" ? await askGroq(fullSystem, messages, signal) : await askGemini(fullSystem, messages, signal);
      if (out.text && out.text.trim()) return res.status(200).json({ reply: out.text.trim(), provider: kind });
      lastStatus = out.status || 502;
    } catch (e) {
      console.error(kind, "failed", e?.message || e);
    }
  }
  return bad(res, lastStatus === 429 ? 429 : 502, "The AI service had a problem.");
}
