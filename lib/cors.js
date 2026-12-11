
// Returns true if the request was fully handled (preflight or blocked).
// ALLOWED_ORIGIN may hold several origins separated by commas.
const allowedList = () =>
  (process.env.ALLOWED_ORIGIN || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);

export function cors(req, res) {
  const origin = req.headers.origin;
  const ok = Boolean(origin && allowedList().includes(origin));

  res.setHeader("Vary", "Origin");
  if (ok) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, apikey"
    );
    res.setHeader("Access-Control-Max-Age", "86400");
  }

  if (req.method === "OPTIONS") {
    res.status(ok ? 204 : 403).end();
    return true;
  }
  return false;
}
