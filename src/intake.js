// No AI requests or third-party contact enrichment. Signals only quarantine;
// an owner can inspect and approve a legitimate inquiry.
const HOSTS = new Set(["www.ulloa-construction.com", "ulloa-construction.com"]);
function reviewReason(p) {
  const text = (p.message || "").toLowerCase();
  if (/^(?:no[._-]?reply|do[._-]?not[._-]?reply|mailer[._-]?daemon|postmaster)@/i.test(p.email || ""))
    return "automated_mailbox";
  if (/\b(?:seo services|seo agency|backlink(?:s)?|guest post(?:ing)? services|link building services|rank (?:your|you on) (?:website|google)|google ranking|search engine optimization services|digital marketing agency|website redesign services|lead generation services|buy (?:website )?traffic|we can get you more leads|sell you leads)\b/i.test(text))
    return "promotional_content";
  if ((text.match(/https?:\/\/|www\./g) || []).length >= 3)
    return "multiple_links";
  return null;
}

// Missing/temporarily unavailable verification never authorizes email.
// Invalid or forged challenges are rejected. No IP or contact details sent.
async function verifyTurnstile(token, fetcher = fetch) {
  if (!token) return "missing";
  if (typeof token !== "string" || token.length > 2048) return "invalid";
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return "unavailable";
  try {
    const response = await fetcher("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({secret, response: token}),
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    if (!response.ok) return "unavailable";
    const result = await response.json();
    if (result.success === true)
      return HOSTS.has(result.hostname) && result.action === "estimate" ? "verified" : "invalid";
    if ((result["error-codes"] || []).some(x => ["internal-error","invalid-input-secret","missing-input-secret"].includes(x)))
      return "unavailable";
    return "invalid";
  } catch {
    return "unavailable";
  }
}
module.exports = { reviewReason, verifyTurnstile };
