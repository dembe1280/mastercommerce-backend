import { createClient } from "@supabase/supabase-js";

export function serviceDb() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Premium billing is not configured on the server.");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

export function paystackHeaders() {
  if (!process.env.PAYSTACK_SECRET_KEY) throw new Error("Paystack is not configured.");
  return { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`, "Content-Type": "application/json" };
}

export async function paystack(path, body, method = "POST") {
  const r = await fetch(`https://api.paystack.co${path}`, {
    method, headers: paystackHeaders(), ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.status === false) throw new Error(data.message || `Paystack request failed (${r.status}).`);
  return data.data;
}

export function classifyUsage(messages, attachments = []) {
  const question = String(messages?.filter(m => m.role === "user").at(-1)?.content || "").toLowerCase();
  const all = messages.map(m => String(m.content || "").toLowerCase()).join(" ");
  const hasAttachment = attachments.length > 0;
  const math = /\b(calculate|compute|solve|derive|prove|equation|integral|differentiat|regression|variance|standard deviation|trial balance|ledger|financial statement|cash flow|reconcile|depreciation|consolidat|tax)\b/.test(question);
  const multi = /\b(step[- ]by[- ]step|in detail|comprehensive|compare and contrast|evaluate|analyse|analyze|critically|multiple scenarios|show all workings|full solution|case study|prepare .*statement)\b/.test(question);
  const multiPart = (question.match(/\?|\b(firstly|secondly|thirdly|part [a-z0-9]|1\)|2\)|3\))/g) || []).length >= 3;
  const technical = /\b(ifrs|ias \d+|vat|inventory valuation|break[- ]even|capital budgeting|npv|irr|variance analysis|cost accounting|audit risk|consolidated)\b/.test(all);
  // Deliberately based on reasoning/task characteristics, not message length alone.
  if (hasAttachment || (math && (multi || multiPart)) || (multi && technical) || multiPart) return { tier: "deep", cost: 5 };
  if (math || multi || technical) return { tier: "intermediate", cost: 3 };
  return { tier: "basic", cost: 1 };
}
