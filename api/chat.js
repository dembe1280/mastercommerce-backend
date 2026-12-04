import { cors } from "../lib/cors.js";
import { requireUser } from "../lib/auth.js";
import { limit } from "../lib/ratelimit.js";

const GROQ_MODEL = process.env.GROQ_MODEL || "llama-3.3-70b-versatile";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

const MAX_MESSAGES = 20;
const MAX_TEXT = 4000;
const MAX_ATTACHMENTS = 3;
const MAX_BASE64_TOTAL = 3_000_000; // Vercel's body cap is 4.5 MB
const ALLOWED_MIME = new Set(["image/png", "image/jpeg", "image/webp", "application/pdf"]);

const SYSTEM_PROMPT =
  "You are Mastercommerce, a patient tutor for Accounting, Economics and Mathematics. " +
  "Explain step by step, show workings, and use clear examples. " +
  "If a question is outside these subjects, answer briefly and steer back to studying. " +
  "If you are unsure, say so rather than guessing.";

function bad(res, code, msg) {
  return res.status(code).json({ error: msg });
}

async function timedFetch(url, options, ms = 25_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Text-only chat goes to Groq (fast, cheap).
async function callGroq(messages) {
  const r = await timedFetch(GROQ_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model: GROQ_MODEL,
      messages: [{ role: "system", content: SYSTEM_PROMPT }, ...messages],
      max_tokens: 1024,
      temperature: 0.5,
    }),
  });
  if (!r.ok) throw new Error(`groq ${r.status}: ${await r.text()}`);
  const data = await r.json();
  return (data.choices?.[0]?.message?.content || "").trim();
}

// Chats with images or PDFs go to Gemini. Also used as a fallback if Groq fails.
async function callGemini(messages, attachments) {
  const contents = messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));
  const last = contents[contents.length - 1];
  for (const a of attachments) {
    last.parts.push({ inlineData: { mimeType: a.mimeType, data: a.data } });
  }

  const r = await timedFetch(GEMINI_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": process.env.GEMINI_API_KEY,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents,
      generationConfig: { maxOutputTokens: 1024, temperature: 0.5 },
    }),
  });
  if (!r.ok) throw new Error(`gemini ${r.status}: ${await r.text()}`);
  const data = await r.json();
  return (data.candidates?.[0]?.content?.parts || [])
    .map((p) => p.text || "")
    .join("")
    .trim();
}

export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== "POST") return bad(res, 405, "Method not allowed");

  // 1. Auth
  const user = await requireUser(req);
  if (!user) return bad(res, 401, "Please log in.");

  // 2. Rate limit
  let rl;
  try {
    rl = await limit(user.id);
  } catch (e) {
    console.error("ratelimit error", e);
    return bad(res, 503, "Service temporarily unavailable.");
  }
  if (!rl.ok) {
    res.setHeader("Retry-After", String(rl.retryAfter));
    return bad(res, 429, rl.reason);
  }

  // 3. Validate input
  const body = req.body;
  if (!body || !Array.isArray(body.messages) || body.messages.length === 0) {
    return bad(res, 400, "messages is required.");
  }
  const messages = body.messages.slice(-MAX_MESSAGES);
  for (const m of messages) {
    if (
      !m ||
      (m.role !== "user" && m.role !== "assistant") ||
      typeof m.content !== "string" ||
      m.content.length === 0 ||
      m.content.length > MAX_TEXT
    ) {
      return bad(res, 400, "Invalid message.");
    }
  }
  if (messages[messages.length - 1].role !== "user") {
    return bad(res, 400, "Last message must be from the user.");
  }

  const attachments = Array.isArray(body.attachments) ? body.attachments : [];
  if (attachments.length > MAX_ATTACHMENTS) return bad(res, 400, "Too many attachments.");
  let total = 0;
  for (const a of attachments) {
    if (!a || !ALLOWED_MIME.has(a.mimeType) || typeof a.data !== "string" || !/^[A-Za-z0-9+/=]+$/.test(a.data)) {
      return bad(res, 400, "Unsupported attachment. Use PNG, JPEG, WebP or PDF.");
    }
    total += a.data.length;
  }
  if (total > MAX_BASE64_TOTAL) return bad(res, 413, "Attachments too large.");

  // 4. Route: files -> Gemini, text -> Groq (with Gemini as backup)
  try {
    let reply = "";
    if (attachments.length > 0) {
      reply = await callGemini(messages, attachments);
    } else {
      try {
        reply = await callGroq(messages);
      } catch (e) {
        console.error("groq failed, trying gemini", e);
        if (!process.env.GEMINI_API_KEY) throw e;
        reply = await callGemini(messages, []);
      }
    }
    if (!reply) return bad(res, 502, "No answer was returned. Try rephrasing.");
    return res.status(200).json({ reply });
  } catch (e) {
    const timedOut = e?.name === "AbortError";
    console.error("chat error", e);
    return bad(res, timedOut ? 504 : 502, timedOut ? "The request timed out." : "The AI service had a problem. Try again.");
  }
}
