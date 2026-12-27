const { Resend } = require("resend");

// Lazy init so the module can load without env vars set yet
let _resend;
function getResend() {
  if (!_resend) _resend = new Resend(process.env.RESEND_API_KEY);
  return _resend;
}

/**
 * Send a plain-text email via Resend.
 */
async function sendEmail({ to, subject, body, key }) {
  const { data, error } = await getResend().emails.send(
    {
      from:
        process.env.FROM_EMAIL || "David Ulloa <david@ulloa-construction.com>",
      replyTo: process.env.OWNER_EMAIL,
      to,
      subject,
      text: body,
    },
    { idempotencyKey: key },
  );

  if (error) {
    const failure = new Error("Provider rejected email");
    failure.status =
      error.name === "rate_limit_exceeded" ? 429 : error.statusCode;
    throw failure;
  }

  return data.id;
}

module.exports = { sendEmail };
