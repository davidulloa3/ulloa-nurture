if (require.main === module) require("dotenv").config();
const express = require("express");
const cors = require("cors");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { staff } = require("./security");
const { startScheduler, wake } = require("./scheduler");

function createApp(db, notify = wake, verify) {
  const app = express();
  app.disable("x-powered-by");
  // Set only after verifying the ingress proxy replaces forwarded headers.
  if (process.env.TRUST_PROXY_HOPS === "1") app.set("trust proxy", 1);
  app.use((req, res, next) => {
    res.set("X-Content-Type-Options", "nosniff");
    if (req.path === "/webhook/formspree") {
      const id = randomUUID();
      res.set("X-Request-Id", id);
      res.once("finish", () => {
        if (res.statusCode >= 400)
          console.warn("estimate_failed", id, res.statusCode);
      });
    }
    next();
  });
  app.get("/health", (_, res) =>
    res.json({ status: "ok", timestamp: new Date().toISOString() }),
  );
  const origins = [
    "https://ulloa-construction.com",
    "https://www.ulloa-construction.com",
    "http://localhost:3000",
  ];
  app.use("/webhook/formspree", cors({ origin: origins }), (req, res, next) =>
    req.get("origin") && !origins.includes(req.get("origin"))
      ? res.sendStatus(403)
      : next(),
  );
  app.use(
    express.json({ limit: "16kb" }),
    express.urlencoded({ extended: false, limit: "16kb", parameterLimit: 100 }),
  );
  app.use("/webhook", require("./routes/webhook")(db, notify, verify));
  app.use(staff);
  app.use("/api/leads", require("./routes/leads")(db, notify));
  app.use(express.static(path.join(__dirname, "dashboard")));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    res
      .status(err.status === 413 ? 413 : err.status === 400 ? 400 : 500)
      .json({ error: "Request failed" });
  });
  return app;
}
if (require.main === module) {
  createApp(require("./db/supabase")).listen(
    process.env.PORT || 3000,
    startScheduler,
  );
}
module.exports = { createApp };
