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
    const target = () => rpc("delivery_target", { job });
    let receipt = null,
      outcome = "skipped",
      sending = false;
    try {
      const lead = await target();
      if (lead) {
        const customer = j.kind === "customer";
        const sms = j.channel === "sms";
        const to = customer
          ? sms
            ? lead.phone
            : lead.email
          : sms
            ? process.env.OWNER_PHONE_NUMBER
            : process.env.OWNER_EMAIL;
        if (!to || !process.env.PUBLIC_BASE_URL)
          throw new Error("Configuration incomplete");
        let subject =
          j.kind === "reply" ? "Customer SMS reply" : "New estimate request";
        let body =
          "Ulloa Construction: " +
          subject +
          " (" +
          lead.id.slice(0, 8) +
          "). Open the secure dashboard: " +
          process.env.PUBLIC_BASE_URL +
          "/#lead=" +
          lead.id;
        if (customer) {
          const args = {
            lead: {
              name: lead.name.split(/\s/)[0],
              service_type: lead.service_type,
            },
            dayNumber: Number(j.step),
          };
          if (sms)
            body =
              (await providers.generateSMSMessage(args)) +
              " Reply STOP to opt out.";
          else {
            const message = await providers.generateEmailMessage(args);
            subject = message.subject;
            body =
              message.body +
              "\n\nUnsubscribe: " +
              process.env.PUBLIC_BASE_URL +
              "/webhook/unsubscribe/" +
              job;
          }
        }
        // Consent, suppression or takeover may have changed while generating text.
        if (!customer || (await target())) {
          sending = true;
          receipt = sms
            ? await providers.sendSMS({ to, body })
            : await providers.sendEmail({ to, subject, body, key: job });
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
