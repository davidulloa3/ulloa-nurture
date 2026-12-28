const express = require("express");
const { createHash } = require("node:crypto");
const { limit, phone } = require("../security");
const { reviewReason, verifyTurnstile } = require("../intake");
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function estimate(b) {
  function field(v, max) {
    if (v == null) return null;
    if (typeof v !== "string" || v.length > max || v.includes("\0"))
      throw new Error("Invalid field");
    return v.trim() || null;
  }
  const raw = field(b.phone || b.Phone, 24);
  const p = {
    name: field(b.name || b.Name, 120),
    phone: raw && phone(raw),
    email: field(b.email || b.Email, 254)?.toLowerCase() || null,
    service: field(b.service || b.Service || b["service-type"], 120),
    message: field(b.message || b.Message, 4000),
    city: field(b.city, 100),
    submission_id: field(b.submission_id, 36),
  };
  if (
    !p.name ||
    (!p.email && !p.phone) ||
    (raw && !p.phone) ||
    (p.email && !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(p.email)) ||
    (p.submission_id && !uuid.test(p.submission_id)) ||
    b.website
  )
    return null;
  p.version = b.consent_version === "estimate-v1" ? "estimate-v1" : null;
  p.sms = !!(p.version && p.phone && b.sms_consent === true);
  p.email_opt = !!(p.version && p.email && b.email_consent === true);
  p.submission_hash = createHash("sha256")
    .update(JSON.stringify(p))
    .digest("hex");
  return p;
}
module.exports = (db, wake, verify = verifyTurnstile) => {
  const router = express.Router();
  router.post("/formspree", limit(12), async (req, res) => {
    let p;
    try {
      p = estimate(req.body);
    } catch {
      p = null;
    }
    if (!p) return res.status(400).json({ error: "Check contact details" });
    try {
      const reason = reviewReason(p);
      const verification = await verify(req.body.turnstile_token);
      if (verification === "invalid") return res.status(400).json({ error: "Please complete verification again" });
      p.review_reason = reason || (verification === "verified" ? null : "unverified_challenge");
      p.review_state = p.review_reason ? "held" : "approved";
      const { data, error } = await db.rpc("store_estimate", { p });
      if (error?.code === "PT409") return res.sendStatus(409);
      if (error || !uuid.test(data)) throw new Error();
      res.json({ success: true, lead_id: data });
      setImmediate(wake);
    } catch {
      res.status(503).json({ error: "Unable to confirm submission" });
    }
  });

  router.post("/twilio/inbound", async (req, res) => {
    const {
      TWILIO_AUTH_TOKEN,
      TWILIO_ACCOUNT_SID,
      TWILIO_PHONE_NUMBER,
      PUBLIC_BASE_URL,
    } = process.env;
    const b = req.body;
    if (
      !TWILIO_AUTH_TOKEN ||
      !TWILIO_ACCOUNT_SID ||
      !TWILIO_PHONE_NUMBER ||
      !PUBLIC_BASE_URL ||
      !req.is("application/x-www-form-urlencoded") ||
      !require("twilio").validateRequest(
        TWILIO_AUTH_TOKEN,
        req.get("X-Twilio-Signature") || "",
        PUBLIC_BASE_URL + req.originalUrl,
        b,
      ) ||
      b.AccountSid !== TWILIO_ACCOUNT_SID ||
      b.To !== TWILIO_PHONE_NUMBER
    )
      return res.sendStatus(403);
    const sender = phone(b.From || "");
    if (!sender || !b.MessageSid) return res.sendStatus(400);
    const body_text = String(b.Body || "");
    const stopped =
      b.OptOutType === "STOP" ||
      /^(stop|stopall|cancel|end|quit|unsubscribe|revoke|optout|opt out)[.!]?$/i.test(
        body_text.trim(),
      );
    try {
      const { error } = await db.rpc("record_reply", {
        sender,
        body_text,
        sid: b.MessageSid,
        stopped,
      });
      if (error) throw new Error();
      res.type("text/xml").send("<Response/>");
      setImmediate(wake);
    } catch {
      res.sendStatus(503);
    }
  });
  // Random email job UUID is a single-purpose bearer capability. GET never changes preferences.
  router.get("/unsubscribe/:id", (_, res) =>
    res
      .set({
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
      })
      .send(
        '<html lang="en"><title>Ulloa Construction</title><form method="post"><button>Unsubscribe from Ulloa Construction estimate emails</button></form></html>',
      ),
  );
  router.post("/unsubscribe/:id", limit(30), async (req, res) => {
    if (!uuid.test(req.params.id)) return res.sendStatus(400);
    try {
      const { error } = await db.rpc("stop_email", { job: req.params.id });
      if (error) throw new Error();
      res.type("text").send("Unsubscribe request processed.");
    } catch {
      res.sendStatus(503);
    }
  });
  return router;
};
