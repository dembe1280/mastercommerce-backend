# Mastercommerce backend (Vercel + Supabase + Upstash + Groq + Gemini)

Endpoint: `POST /api/chat`. Requires a logged-in user. Text chats go to Groq; chats with images/PDFs go to Gemini (Gemini is also the backup if Groq fails). API keys never reach the browser.

## Setup

1. **Supabase** (login): create a project at supabase.com.
   - Authentication > Providers: enable Email (turn on "Confirm email").
   - Authentication > URL Configuration: set Site URL to your site.
   - Project Settings > API: copy the **Project URL** and **anon public** key.
2. **Upstash** (rate limiting): create a free Redis database at upstash.com. Copy the REST URL and REST token.
3. **Groq**: create a key at console.groq.com. **Gemini**: create a key at aistudio.google.com. Set a spending cap if you enable billing.
4. **Vercel**: push this folder to GitHub, import it in Vercel, then add every variable from `.env.example` under Settings > Environment Variables. Redeploy.
5. Test (after logging in on your site and getting a token):
   curl -X POST https://YOUR-PROJECT.vercel.app/api/chat \
     -H "Authorization: Bearer USER_TOKEN" -H "Content-Type: application/json" \
     -d '{"messages":[{"role":"user","content":"What is a trial balance?"}]}'

## Frontend

```html
<script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
<script>
  const sb = supabase.createClient("SUPABASE_URL", "SUPABASE_ANON_KEY"); // anon key is safe to expose

  async function signUp(email, password) { return sb.auth.signUp({ email, password }); }
  async function logIn(email, password)  { return sb.auth.signInWithPassword({ email, password }); }
  async function logOut()                { return sb.auth.signOut(); }

  async function ask(messages, attachments = []) {
    const { data } = await sb.auth.getSession();
    const token = data.session?.access_token;
    if (!token) throw new Error("Please log in.");

    const r = await fetch("https://YOUR-PROJECT.vercel.app/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ messages, attachments })
    });
    const out = await r.json();
    if (!r.ok) throw new Error(out.error || "Request failed");
    return out.reply;
  }
  // messages: [{ role: "user" | "assistant", content: "..." }]
  // attachments: [{ mimeType: "image/png", data: "<base64 without the data: prefix>" }]
</script>
```

## Limits (edit in code)
- 8 requests/min and 100/day per user: `lib/ratelimit.js`
- 20 messages, 4000 chars each, 3 attachments (PNG/JPEG/WebP/PDF, ~2 MB total): `api/chat.js`
- Only requests from `ALLOWED_ORIGIN` pass browser CORS checks.

## Notes
- Update your privacy policy: chats and uploads are sent to Google (Gemini) and accounts are stored in Supabase.
- `GROQ_MODEL` (default `llama-3.3-70b-versatile`) and `GEMINI_MODEL` (default `gemini-2.5-flash`) can be changed in Vercel if a model is retired. Check each provider's model list.
- Larger uploads need a different approach (upload to storage, then pass a URL), since Vercel caps request bodies at 4.5 MB.
