// GitHub path: supabase/functions/chat/index.ts
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  try {
    // Expects: { "messages": [{ "role": "user", "content": "Hi" }] }
    const { messages } = await req.json();
    if (!Array.isArray(messages) || messages.length === 0) {
      return reply({ error: "messages is required" }, 400);
    }

    // Keep requests small so costs stay under control
    const recent = messages.slice(-10).map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: String(m.content).slice(0, 2000),
    }));
    while (recent.length && recent[0].role !== "user") recent.shift();
    if (!recent.length) return reply({ error: "no user message" }, 400);

    const db = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );
    const { data: settings, error } = await db
      .from("bot_settings")
      .select("system_prompt, model, max_tokens")
      .eq("id", 1)
      .single();
    if (error) throw error;

    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": Deno.env.get("ANTHROPIC_API_KEY")!,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: settings.model,
        max_tokens: settings.max_tokens,
        system: settings.system_prompt,
        messages: recent,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(JSON.stringify(data));

    const text = data.content
      .filter((b: { type: string }) => b.type === "text")
      .map((b: { text: string }) => b.text)
      .join("");

    return reply({ reply: text });
  } catch (err) {
    console.error(err);
    return reply({ error: "Something went wrong. Please try again." }, 500);
  }
});
