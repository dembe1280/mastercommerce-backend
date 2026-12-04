import { cors } from "../lib/cors.js";
import { requireUser } from "../lib/auth.js";
import { limit } from "../lib/ratelimit.js";

const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
const STREAM_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`;

const MAX_MESSAGES = 20;
const MAX_USER_TEXT = 6000;
const MAX_ASSISTANT_TEXT = 20000;
const MAX_SYSTEM = 20000;
const MAX_ATTACHMENTS = 3;
const MAX_BASE64_TOTAL = 3_000_000;
const ALLOWED_MIME = new Set(["image/png", "image/jpeg", "image/webp", "application/pdf"]);

const DEFAULT_SYSTEM =
  "You are Mastercommerce, a friendly assistant. Answer exactly what was asked, briefly and directly. " +
  "Show workings for calculations. Never steer the user back to studies and never mention your specialty unless asked. " +
  "If you are unsure, say so rather than guessing.";

function bad(res, code, msg) {
  return res.status(code).json({ error: msg });
}

function buildContents(messages, attachments) {
  const contents = messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));
  if (attachments.length) {
    const last = contents[contents.length - 1];
    for (const a of attachments) {
      last.parts.push({ inlineData: { mimeType: a.mimeType, data: a.data } });
    }
  }
  return contents;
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

  const body = req.body;
  if (!body || !Array.isArray(body.messages) || body.messages.length === 0) {
    return bad(res, 400, "messages is required.");
  }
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
      return bad(res, 400, "Your message is empty or too long.");
    }
  }
  if (messages[messages.length - 1].role !== "user") {
    return bad(res, 400, "Last message must be from the user.");
  }

  let system = DEFAULT_SYSTEM;
  if (body.system !== undefined && body.system !== null) {
    if (typeof body.system !== "string" || body.system.length > MAX_SYSTEM) {
      return bad(res, 400, "Invalid system prompt.");
    }
    if (body.system.trim()) system = body.system;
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

  const wantStream = body.stream === true;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 28_000);
  try {
    const r = await fetch(wantStream ? STREAM_ENDPOINT : ENDPOINT, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": process.env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: buildContents(messages, attachments),
        generationConfig: { maxOutputTokens: 3000, temperature: 0.2 },
      }),
    });

    if (!r.ok) {
      console.error("gemini error", r.status, await r.text());
      return bad(res, r.status === 429 ? 429 : 502, r.status === 429 ? "The AI is busy. Wait a moment and try again." : "The AI service had a problem. Try again.");
    }

    if (wantStream) {
      // Send the answer to the browser piece by piece, so the first words appear straight away.
      res.status(200);
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("X-Accel-Buffering", "no");
      const decoder = new TextDecoder();
      let buffer = "";
      let sent = false;
      const flushLine = (line) => {
        line = line.trim();
        if (!line.startsWith("data:")) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") return;
        try {
          const j = JSON.parse(payload);
          const text = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
          if (text) {
            res.write(text);
            sent = true;
          }
        } catch {
          /* ignore a half-received line */
        }
      };
      for await (const chunk of r.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let i;
        while ((i = buffer.indexOf("\n")) >= 0) {
          flushLine(buffer.slice(0, i));
          buffer = buffer.slice(i + 1);
        }
      }
      if (buffer) flushLine(buffer);
      if (!sent) res.write("\u0000ERR:No answer was returned. Try rephrasing.");
      return res.end();
    }

    const data = await r.json();
    const reply = (data.candidates?.[0]?.content?.parts || [])
      .map((p) => p.text || "")
      .join("")
      .trim();

    if (!reply) return bad(res, 502, "No answer was returned. Try rephrasing.");
    return res.status(200).json({ reply });
  } catch (e) {
    const timedOut = e?.name === "AbortError";
    console.error("chat error", e);
    if (res.headersSent) {
      // the answer had already started, so tell the browser in the stream itself
      res.write("\u0000ERR:" + (timedOut ? "The request timed out." : "Something went wrong."));
      return res.end();
    }
    return bad(res, timedOut ? 504 : 500, timedOut ? "The request timed out." : "Something went wrong.");
  } finally {
    clearTimeout(timer);
  }
}
