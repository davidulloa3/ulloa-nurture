const { createHash, timingSafeEqual } = require("node:crypto");
const same = (a, b) =>
  timingSafeEqual(
    ...[a, b].map((v) => createHash("sha256").update(v).digest()),
  );

function limit(max, windowMs = 60000, shared = false) {
  const hits = new Map();
  setInterval(() => {
    for (const [key, v] of hits) if (v.until <= Date.now()) hits.delete(key);
  }, windowMs).unref();
  return (req, res, next) => {
    const now = Date.now();
    const forwarded = process.env.TRUST_PROXY_HOPS === "1"
      ? req.get("x-real-ip")
      : undefined;
    const key = shared ? "global" : forwarded && require("node:net").isIP(forwarded)
      ? forwarded
      : req.socket.remoteAddress || "unknown";
    let hit = hits.get(key);
    if (!hit || hit.until <= now) {
      if (hits.size >= 10000) return res.sendStatus(429);
      hit = { count: 0, until: now + windowMs };
      hits.set(key, hit);
    }
    if (++hit.count > max)
      return res
        .set("Retry-After", String(Math.ceil((hit.until - now) / 1000)))
        .sendStatus(429);
    next();
  };
}
const failures = limit(10, 60000, true);
function staff(req, res, next) {
  const { CRM_USER, CRM_PASSWORD, PUBLIC_BASE_URL } = process.env;
  res.set({
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  if (
    !CRM_USER ||
    !CRM_PASSWORD ||
    CRM_PASSWORD.length < 24 ||
    !PUBLIC_BASE_URL
  )
    return res.sendStatus(503);
  if (
    !req.secure &&
    !(
      PUBLIC_BASE_URL.startsWith("http://127.0.0.1:") &&
      req.socket.remoteAddress === "127.0.0.1"
    )
  )
    return res.sendStatus(403);
  const token =
    (req.get("Authorization") || "").match(/^Basic (\S+)$/i)?.[1] || "";
  if (
    !same(
      Buffer.from(token, "base64").toString(),
      CRM_USER + ":" + CRM_PASSWORD,
    )
  ) {
    return failures(req, res, () =>
      res.set("WWW-Authenticate", 'Basic realm="Ulloa staff"').sendStatus(401),
    );
  }
  if (
    !["GET", "HEAD"].includes(req.method) &&
    (req.get("origin") !== PUBLIC_BASE_URL ||
      (req.method !== "DELETE" && !req.is("application/json")))
  )
    return res.sendStatus(403);
  next();
}
function phone(value) {
  if (!/^\+?[0-9 ().-]{10,24}$/.test(value)) return null;
  const digits = value.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(digits) && !/^(\d)\1+$/.test(digits)
    ? "+1" + digits
    : null;
}
module.exports = { limit, staff, phone };
