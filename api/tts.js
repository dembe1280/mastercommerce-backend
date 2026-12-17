import { cors } from "../lib/cors.js";
import { requireUser } from "../lib/auth.js";
import { limit } from "../lib/ratelimit.js";
import { serviceDb } from "../lib/premium.js";

const MAX_TEXT = 900; // keeps one audio reply well under Vercel's 4.5 MB limit

/* Gemini returns raw 16-bit mono PCM; browsers need a WAV header in front of it. */
function toWav(pcm, rate) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  const user = await requireUser(req);
  if (!user) return res.status(401).json({ error: "Please log in." });

  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  if (!text || text.length > MAX_TEXT) return res.status(400).json({ error: "Text is empty or too long." });

  try {
    const rl = await limit("tts:" + user.id); // separate from the chat limit
    if (!rl.ok) return res.status(429).json({ error: rl.reason });

    const { data: s, error } = await serviceDb()
      .from("mc_ai_voice").select("enabled, voice, model, style").eq("id", 1).maybeSingle();
    if (error) throw error;
    if (!s?.enabled) return res.status(503).json({ error: "AI voice is off." });

    // Gemini 3.8 reads all text aloud, so its style goes in a separate field
    const part = s.model.startsWith("gemini-3.8")
      ? { text, speech_metadata: { style: s.style } }
      : { text: `${s.style}:\n${text}` };
    const started = Date.now();
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(s.model)}:generateContent`,
      {
        method: "POST",
        signal: AbortSignal.timeout(45_000),
        headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [part] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: s.voice } } },
          },
        }),
      }
    );
    console.log("tts", s.model, r.status, text.length, "chars", Date.now() - started, "ms");
    if (!r.ok) {
      console.error("tts error", r.status, (await r.text()).slice(0, 300));
      return res.status(502).json({ error: "Voice is unavailable." });
    }
    const audio = (await r.json()).candidates?.[0]?.content?.parts?.find((p) => p.inlineData)?.inlineData;
    if (!audio?.data) return res.status(502).json({ error: "No audio returned." });

    let out = Buffer.from(audio.data, "base64");
    if (!/wav/i.test(audio.mimeType || "")) out = toWav(out, Number(/rate=(\d+)/.exec(audio.mimeType || "")?.[1]) || 24000);
    res.setHeader("Content-Type", "audio/wav");
    return res.status(200).send(out);
  } catch (e) {
    console.error("tts failed", e?.message || e);
    return res.status(500).json({ error: "Voice is unavailable." });
  }
}
