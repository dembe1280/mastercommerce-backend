import { cors } from "../lib/cors.js";
import { requireUser } from "../lib/auth.js";
import { limit } from "../lib/ratelimit.js";

/* ---------------------------------------------------------------
   Settings (all can be changed in Vercel > Settings > Environment Variables)
   GEMINI_MODEL           main model                  (default gemini-3.8-flash)
   GEMINI_FALLBACK_MODEL  used if the main one is busy (default gemini-3.5-flash-lite)
   GEMINI_THINKING        low | medium | minimal | high  (forces one level for every question)
   GEMINI_MAX_OUTPUT      max answer length in tokens (default 8192)
---------------------------------------------------------------- */
const MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";
const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash-lite";
const FORCED_THINKING = (process.env.GEMINI_THINKING || "").toLowerCase();
const MAX_OUTPUT = Math.min(Math.max(Number(process.env.GEMINI_MAX_OUTPUT) || 8192, 1024), 32768);

const BASE = "https://generativelanguage.googleapis.com/v1beta/models/";
const url = (model, stream) =>
  `${BASE}${encodeURIComponent(model)}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;

const MAX_MESSAGES = 20;
const MAX_USER_TEXT = 16000; // was 6000: a pasted trial balance plus the layout hints did not fit
const MAX_ASSISTANT_TEXT = 40000;
const MAX_SYSTEM = 20000;
const MAX_ATTACHMENTS = 3;
const MAX_BASE64_TOTAL = 3_000_000;
const ALLOWED_MIME = new Set(["image/png", "image/jpeg", "image/webp", "application/pdf"]);

const FIRST_BYTE_MS = 25_000; // waiting for Gemini to start answering
const DEADLINE_MS = 55_000; // whole request; must stay under maxDuration in vercel.json (60)

const DEFAULT_SYSTEM =
  "You are Mastercommerce, a friendly assistant. Answer exactly what was asked, briefly and directly. " +
  "Show workings for calculations. Never steer the user back to studies and never mention your specialty unless asked. " +
  "If you are unsure, say so rather than guessing.";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bad = (res, code, msg) => res.status(code).json({ error: msg });

function buildContents(messages, attachments) {
  const contents = messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));
  if (attachments.length) {
    const last = contents[contents.length - 1];
    for (const a of attachments) last.parts.push({ inlineData: { mimeType: a.mimeType, data: a.data } });
  }
  return contents;
}

/* Gemini 3.x uses thinkingLevel, Gemini 2.5 uses thinkingBudget.
   Thinking tokens count against maxOutputTokens, which is why long statements used to be cut off. */
function thinkingFor(model, effort) {
  const major = Number((/gemini-(\d+)/.exec(model) || [])[1]);
  if (!major) return undefined;
  const level = ["minimal", "low", "medium", "high"].includes(FORCED_THINKING)
    ? FORCED_THINKING
    : effort === "medium"
      ? "medium"
      : "low";
  if (major >= 3) return { thinkingLevel: level };
  return { thinkingBudget: { minimal: 0, low: 256, medium: 1024, high: 4096 }[level] };
}

function buildBody({ model, system, contents, effort, withThinking }) {
  const generationConfig = { maxOutputTokens: MAX_OUTPUT, temperature: 0.2 };
  const t = withThinking ? thinkingFor(model, effort) : undefined;
  if (t) generationConfig.thinkingConfig = t;
  return JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig });
}

/* Calls Gemini. If the main model is busy (429/5xx) it retries once on the fallback model.
   If a model rejects the thinking setting (400) it retries once without it. */
async function callGemini({ stream, system, contents, effort, signal }) {
  let model = MODEL;
  let withThinking = true;
  let last = { status: 502, text: "" };
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(url(model, stream), {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
      body: buildBody({ model, system, contents, effort, withThinking }),
    });
    if (r.ok) return { r };
    last = { status: r.status, text: await r.text().catch(() => "") };
    console.error("gemini error", model, last.status, last.text.slice(0, 300));
    if (r.status === 400 && withThinking && /think/i.test(last.text)) {
      withThinking = false;
      continue;
    }
    if ((r.status === 429 || r.status >= 500) && FALLBACK_MODEL && model !== FALLBACK_MODEL) {
      model = FALLBACK_MODEL;
      await sleep(250);
      continue;
    }
    break;
  }
  return { error: last };
}

const textOf = (j) =>
  (j.candidates?.[0]?.content?.parts || [])
    .filter((p) => !p.thought)
    .map((p) => p.text || "")
    .join("");

function validate(body) {
  if (!body || !Array.isArray(body.messages) || body.messages.length === 0) return { error: "messages is required." };
  const messages = body.messages.slice(-MAX_MESSAGES);
  for (const m of messages) {
    const max = m && m.role === "assistant" ? MAX_ASSISTANT_TEXT : MAX_USER_TEXT;
    if (
      !m ||
      (m.role !== "user" && m.role !== "assistant") ||
      typeof m.content !== "string" ||
      m.content.length === 0 ||
      m.content.length > max
    ) {
      return { error: "Your message is empty or too long." };
    }
  }
  if (messages[messages.length - 1].role !== "user") return { error: "Last message must be from the user." };

  let system = DEFAULT_SYSTEM;
  if (body.system !== undefined && body.system !== null) {
    if (typeof body.system !== "string" || body.system.length > MAX_SYSTEM) return { error: "Invalid system prompt." };
    if (body.system.trim()) system = body.system;
  }

  const attachments = Array.isArray(body.attachments) ? body.attachments : [];
  if (attachments.length > MAX_ATTACHMENTS) return { error: "Too many attachments." };
  let total = 0;
  for (const a of attachments) {
    if (!a || !ALLOWED_MIME.has(a.mimeType) || typeof a.data !== "string" || !/^[A-Za-z0-9+/=]+$/.test(a.data)) {
      return { error: "Unsupported attachment. Use PNG, JPEG, WebP or PDF." };
    }
    total += a.data.length;
  }
  if (total > MAX_BASE64_TOTAL) return { error: "Attachments too large.", code: 413 };

  return { messages, system, attachments, effort: body.effort === "medium" ? "medium" : "low" };
}

export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== "POST") return bad(res, 405, "Method not allowed");

  const user = await requireUser(req);
  if (!user) return bad(res, 401, "Please log in.");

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

  const v = validate(req.body);
  if (v.error) return bad(res, v.code || 400, v.error);

  const wantStream = req.body.stream === true;
  const contents = buildContents(v.messages, v.attachments);

  const controller = new AbortController();
  const headerTimer = setTimeout(() => controller.abort(), FIRST_BYTE_MS);
  const deadlineTimer = setTimeout(() => controller.abort(), DEADLINE_MS);
  // If the learner closes the tab, stop paying for an answer nobody will read.
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const { r, error } = await callGemini({
      stream: wantStream,
      system: v.system,
      contents,
      effort: v.effort,
      signal: controller.signal,
    });
    clearTimeout(headerTimer);

    if (error) {
      const busy = error.status === 429;
      return bad(res, busy ? 429 : 502, busy ? "The AI is busy. Wait a moment and try again." : "The AI service had a problem. Try again.");
    }

    /* ---------- streaming: words appear as soon as Gemini writes them ---------- */
    if (wantStream) {
      res.status(200);
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();

      const decoder = new TextDecoder();
      let buffer = "";
      let sent = false;
      let finish = "";
      let blocked = "";

      const handleLine = (line) => {
        line = line.trim();
        if (!line.startsWith("data:")) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") return;
        try {
          const j = JSON.parse(payload);
          const text = textOf(j);
          if (text) {
            res.write(text);
            sent = true;
          }
          const fr = j.candidates?.[0]?.finishReason;
          if (fr) finish = fr;
          if (j.promptFeedback?.blockReason) blocked = j.promptFeedback.blockReason;
        } catch {
          /* ignore a half-received line */
        }
      };

      try {
        for await (const chunk of r.body) {
          buffer += decoder.decode(chunk, { stream: true });
          let i;
          while ((i = buffer.indexOf("\n")) >= 0) {
            handleLine(buffer.slice(0, i));
            buffer = buffer.slice(i + 1);
          }
        }
        if (buffer) handleLine(buffer);
      } catch (e) {
        if (!res.writableEnded) {
          const timedOut = e?.name === "AbortError";
          if (sent) res.write("\u0000WARN:truncated");
          else res.write("\u0000ERR:" + (timedOut ? "The request timed out." : "Something went wrong."));
        }
        return res.end();
      }

      if (!sent) res.write("\u0000ERR:" + (blocked ? "That request could not be answered." : "No answer was returned. Try rephrasing."));
      else if (finish === "MAX_TOKENS") res.write("\u0000WARN:truncated");
      return res.end();
    }

    /* ---------- one-piece answer (kept for older pages) ---------- */
    const data = await r.json();
    const reply = textOf(data).trim();
    if (!reply) return bad(res, 502, "No answer was returned. Try rephrasing.");
    return res.status(200).json({ reply, truncated: data.candidates?.[0]?.finishReason === "MAX_TOKENS" });
  } catch (e) {
    const timedOut = e?.name === "AbortError";
    console.error("chat error", e);
    if (res.headersSent) {
      if (!res.writableEnded) {
        res.write("\u0000ERR:" + (timedOut ? "The request timed out." : "Something went wrong."));
        res.end();
      }
      return;
    }
    return bad(res, timedOut ? 504 : 500, timedOut ? "The request timed out." : "Something went wrong.");
  } finally {
    clearTimeout(headerTimer);
    clearTimeout(deadlineTimer);
  }
}
