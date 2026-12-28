// Plain-text delivery uses the documented Resend HTTPS endpoint directly.
// This avoids an unused React/HTML rendering dependency and preserves idempotency.
async function sendEmail({ to, subject, body, key }) {
  const apiKey = process.env.RESEND_API_KEY;
  const replyTo = process.env.OWNER_EMAIL;
  if (!apiKey || !replyTo || typeof key !== "string" || !key || key.length > 256)
    throw Object.assign(new Error("Email configuration incomplete"), { status: 400 });
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + apiKey,
      "Content-Type": "application/json",
      "Idempotency-Key": key,
    },
    body: JSON.stringify({
      from: process.env.FROM_EMAIL || "David Ulloa <david@ulloa-construction.com>",
      reply_to: replyTo,
      to: [to],
      subject,
      text: body,
    }),
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  if (!response.ok) {
    // Concurrent/conflicting request must be reconciled with provider history.
    throw Object.assign(new Error("Provider rejected email"), { status: response.status === 409 ? undefined : response.status });
  }
  const result = await response.json();
  if (typeof result.id !== "string" || !result.id) throw new Error("Ambiguous provider response");
  return result.id;
}
module.exports = { sendEmail };
