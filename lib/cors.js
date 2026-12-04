// Returns true if the request was fully handled (preflight or blocked).
export function cors(req, res) {
  const allowed = process.env.ALLOWED_ORIGIN;
  const origin = req.headers.origin;
  const ok = Boolean(origin && allowed && origin === allowed);

  res.setHeader("Vary", "Origin");
  if (ok) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Max-Age", "86400");
  }

  if (req.method === "OPTIONS") {
    res.status(ok ? 204 : 403).end();
    return true;
  }
  return false;
}
