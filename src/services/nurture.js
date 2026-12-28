// Process one durable notification at a time. Claims serialize concurrent workers.
async function drain(db, providers) {
  async function rpc(fn, args = {}) {
    const { data, error } = await db.rpc(fn, args);
    if (error) throw new Error("Delivery storage unavailable");
    return data;
  }
  for (let i = 0; i < 50; i++) {
    const j = await rpc("take_notification");
    if (!j) return;
    const job = j.id;
    // Fail closed if a stale database still hands out SMS jobs.
    if (j.channel !== "email") {
      await rpc("finish_notification", { job, outcome: "skipped", receipt: null });
      continue;
    }
    const target = () => rpc("delivery_target", { job });
    let receipt = null,
      outcome = "skipped",
      sending = false;
    try {
      const lead = await target();
      if (lead) {
        const owner = j.kind === "owner" || j.kind === "reply";
        const to = owner ? process.env.OWNER_EMAIL : lead.email;
        const base = process.env.PUBLIC_BASE_URL;
        if (!to || !base || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(process.env.OWNER_EMAIL || ""))
          throw new Error("Configuration incomplete");
        let subject, body;
        if (owner) {
          subject = j.kind === "reply" ? "Customer SMS reply" : "New estimate request";
          body = [
            "Ulloa Construction | " + subject,
            "Name: " + lead.name,
            "Phone: " + (lead.phone || "Not supplied"),
            "Email: " + (lead.email || "Not supplied"),
            "City: " + (lead.city || "Not supplied"),
            "Service: " + (lead.service_type || "Not supplied"),
            "Secure dashboard: " + base + "/#lead=" + lead.id,
            "",
            "Original estimate message:",
            lead.message || "Not supplied",
          ].join("\n");
        } else {
          if (j.kind === "confirmation") {
            subject = "We received your estimate request";
            body = "Thank you for contacting Ulloa Construction. We received your estimate request. You can reply to this email to share additional details.";
          } else if (j.kind === "customer") {
            ({ subject, body } = await providers.generateEmailMessage({
              lead: {
                name: lead.name.split(/\s/)[0],
                service_type: lead.service_type,
              },
              dayNumber: Number(j.step),
            }));
          } else {
            throw new Error("Unknown job");
          }
          body += "\n\nUnsubscribe: " + base + "/webhook/unsubscribe/" + job;
        }
        // Recheck suppression and follow-up eligibility after generation.
        if (owner || (await target())) {
          sending = true;
          receipt = await providers.sendEmail({ to, subject, body, key: job });
          outcome = receipt ? "sent" : "review";
        }
      }
    } catch (err) {
      const code = err.status || err.statusCode;
      outcome =
        !sending || code === 429
          ? "retry"
          : code >= 400 && code < 500
            ? "failed"
            : "review";
    }
    await rpc("finish_notification", {
      job,
      outcome,
      receipt: receipt || null,
    });
    if (["retry", "failed", "review"].includes(outcome))
      console.warn("delivery", j.kind, j.channel, outcome, j.attempts);
  }
}
module.exports = { drain };
