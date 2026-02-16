const API_BASE = "https://finnhub.io/api/v1";
const ALLOWED_PATHS = new Set(["/quote", "/stock/profile2", "/stock/metric"]);

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const token = process.env.FINNHUB_API_KEY;
  if (!token) {
    res.status(500).json({
      error:
        "Server misconfigured: FINNHUB_API_KEY is missing. Set it in Vercel project env.",
    });
    return;
  }

  const rawPath = Array.isArray(req.query.p) ? req.query.p[0] : req.query.p;
  const path = typeof rawPath === "string" ? rawPath : "";
  if (!path || !path.startsWith("/")) {
    res.status(400).json({ error: "Invalid path. Query param `p` is required." });
    return;
  }

  const splitAt = path.indexOf("?");
  const pathname = splitAt === -1 ? path : path.slice(0, splitAt);
  const search = splitAt === -1 ? "" : path.slice(splitAt + 1);
  if (!ALLOWED_PATHS.has(pathname)) {
    res.status(403).json({ error: "Path not allowed" });
    return;
  }

  const url = new URL(`${API_BASE}${pathname}`);
  if (search) {
    const params = new URLSearchParams(search);
    params.forEach((value, key) => {
      if (key !== "token") {
        url.searchParams.set(key, value);
      }
    });
  }
  url.searchParams.set("token", token);

  try {
    const upstream = await fetch(url.toString());
    const text = await upstream.text();
    const contentType =
      upstream.headers.get("content-type") || "application/json; charset=utf-8";

    res.status(upstream.status);
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "s-maxage=30, stale-while-revalidate=300");
    res.send(text);
  } catch (error) {
    res.status(502).json({
      error: "Failed to fetch Finnhub upstream.",
      detail: String(error?.message || error),
    });
  }
};
