import { createAdminClient } from "@/lib/supabase/admin";
import { sendTeamEmail } from "@/lib/notifications/delivery";
import { renderEmailHtml, type CompanySettings } from "@/lib/email/template";
import { getCompanySettings } from "@/lib/settings";
import type { RateLimiter } from "@/lib/rate-limit";

// Pure rules live in their own server-import-free module (see password-rules.ts)
// so the client form can use them; re-exported here for server callers.
export { MIN_PASSWORD_LENGTH, validateNewPassword } from "@/lib/auth/password-rules";

/**
 * The ONE path a password reset takes, behind both the public "Forgot password?"
 * form and the admin "Send password reset" button, so the two can never drift
 * apart. Supabase owns the token: we ask the admin API to mint a recovery link
 * (single-use, one-hour expiry governed by the project's OTP setting) and we
 * deliver it ourselves from hello@ through the team-email chokepoint — never
 * through Supabase's default SMTP, which only reaches project members.
 *
 * SECURITY. The recovery link is a live credential. It is emailed to the
 * recipient and NOWHERE else: never logged, never returned to a caller, and
 * deliberately NOT written to email_ledger (see ledgerBodyText below). The only
 * place it exists is the recipient's inbox.
 */

/** Where the recovery link lands. Must be on Supabase's Redirect URL allow-list. */
export function resetRedirectUrl(): string {
  const base =
    process.env.NEXT_PUBLIC_SITE_URL ?? "https://support.blankssportsnutrition.com";
  return `${base.replace(/\/+$/, "")}/reset-password`;
}

/** Rate-limit budgets for the public endpoint. Exported so a test can read them. */
export const FORGOT_PASSWORD_LIMITS = {
  perEmail: { limit: 3, windowMs: 60 * 60_000 },
  perIp: { limit: 15, windowMs: 60 * 60_000 },
} as const;

/**
 * Pure gate: both limiters must allow the request. Keyed on the normalised
 * email AND the IP so neither a single address nor a single host can flood,
 * and injected rather than reaching for module state so it is testable.
 */
export function forgotPasswordAllowed(
  emailLimiter: RateLimiter,
  ipLimiter: RateLimiter,
  emailKey: string,
  ip: string,
  now?: number
): boolean {
  // Call BOTH — short-circuiting would let one budget mask the other's count.
  const emailOk = emailLimiter.check(emailKey || ip, now);
  const ipOk = ipLimiter.check(ip, now);
  return emailOk && ipOk;
}

export interface ResetAgent {
  id: string;
  email: string;
  name?: string | null;
}

/** Looks up an ACTIVE agent by email. Inactive or unknown → null (no reset). */
export async function findActiveAgentByEmail(
  email: string
): Promise<ResetAgent | null> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("agents")
    .select("id, email, name, is_active")
    .eq("email", email.trim().toLowerCase())
    .maybeSingle();
  if (!data || data.is_active === false) return null;
  return { id: data.id as string, email: data.email as string, name: data.name as string | null };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Pure: the subject, HTML and plain-text bodies, and the REDACTED ledger line.
 *
 * The link is placed in both rendered bodies and must appear in neither the
 * ledger line nor anything else persisted — the test asserts exactly that, so a
 * future edit that drops the redaction fails loudly rather than quietly logging
 * a working reset link forever.
 */
export function buildResetEmail(
  agent: ResetAgent,
  actionLink: string,
  company: CompanySettings
): { subject: string; bodyText: string; bodyHtml: string; ledgerBodyText: string } {
  const firstName = (agent.name ?? "").trim().split(/\s+/)[0] || "there";
  const brand = company.brand_color || "#111827";

  const innerHtml =
    `<p style="margin:0 0 16px">Hi ${escapeHtml(firstName)},</p>` +
    `<p style="margin:0 0 16px">We received a request to reset the password on your ` +
    `${escapeHtml(company.company_name)} support account. Choose a new one here:</p>` +
    `<p style="margin:0 0 16px"><a href="${escapeHtml(actionLink)}" ` +
    `style="display:inline-block;background:${escapeHtml(brand)};color:#ffffff;` +
    `text-decoration:none;font-weight:600;padding:11px 20px;border-radius:8px">` +
    `Reset your password</a></p>` +
    `<p style="margin:0 0 16px;color:#6b7280;font-size:13px">This link works once and ` +
    `expires in one hour. If the button doesn't work, copy this address into your ` +
    `browser:<br /><span style="word-break:break-all">${escapeHtml(actionLink)}</span></p>` +
    `<p style="margin:0;color:#6b7280;font-size:13px">If you didn't ask for this, you can ` +
    `ignore this email — your password won't change.</p>`;

  const bodyHtml = renderEmailHtml({
    bodyHtml: innerHtml,
    // No signature: this is a system message, not a person writing.
    agent: null,
    company,
    quoted: null,
  });

  // Built by hand rather than via renderEmailText so the URL is guaranteed to
  // survive into the plain-text part intact.
  const bodyText = [
    `Hi ${firstName},`,
    "",
    `We received a request to reset the password on your ${company.company_name} support account. Open this link to choose a new one:`,
    "",
    actionLink,
    "",
    "This link works once and expires in one hour.",
    "",
    "If you didn't ask for this, you can ignore this email — your password won't change.",
  ].join("\n");

  return {
    subject: `Reset your ${company.company_name} support password`,
    bodyText,
    bodyHtml,
    // Deliberately NO link. The ledger is retained indefinitely; the link is a
    // live credential. We record that the mail went out, not its contents.
    ledgerBodyText:
      "Transactional password-reset email sent. The one-time reset link is intentionally not stored in the ledger.",
  };
}

export type ResetSendResult =
  | { status: "sent" }
  | { status: "error"; error: string };

/**
 * Mint a recovery link and email it. Assumes the agent exists (the caller has
 * already resolved it). Returns a result that reflects what actually happened —
 * the admin button surfaces it verbatim; the public form discards it.
 */
export async function sendResetEmailToAgent(
  agent: ResetAgent
): Promise<ResetSendResult> {
  const admin = createAdminClient();

  let actionLink: string;
  try {
    const { data, error } = await admin.auth.admin.generateLink({
      type: "recovery",
      email: agent.email,
      // redirectTo is kept so Supabase's own `action_link` would also land on
      // /reset-password IF that URL is on the allow-list — but we do NOT rely on
      // it. We email the token_hash link below instead, which points straight at
      // our page and needs no allow-list entry. An unlisted redirect silently
      // falls back to the project Site URL (confirmed by hand), which would send
      // a recovery link to the site root rather than the reset form — precisely
      // the silent failure this avoids.
      options: { redirectTo: resetRedirectUrl() },
    });
    const tokenHash = data?.properties?.hashed_token;
    if (error || !tokenHash) {
      return { status: "error", error: error?.message ?? "Could not generate a reset link." };
    }
    // The one-time token, carried to our own page; verifyOtp consumes it there.
    actionLink = `${resetRedirectUrl()}?token_hash=${encodeURIComponent(tokenHash)}&type=recovery`;
  } catch (e) {
    return { status: "error", error: e instanceof Error ? e.message : "Could not generate a reset link." };
  }

  const company = await getCompanySettings();
  const mail = buildResetEmail(agent, actionLink, company);

  const res = await sendTeamEmail({
    kind: "password_reset",
    recipientEmail: agent.email,
    agentId: agent.id,
    subject: mail.subject,
    bodyText: mail.bodyText,
    bodyHtml: mail.bodyHtml,
    // Keep the live link out of the retained ledger; record a redacted line.
    ledgerBodyText: mail.ledgerBodyText,
    // System-generated, so mark it auto and keep it off the inbound re-ticket path.
    extraHeaders: { "X-Blanks-Notification": "1", "Auto-Submitted": "auto-generated" },
    // Transactional: it must reach the person regardless of their daily cap, and
    // it must never be folded into a digest (a reset you only see tomorrow is
    // useless). bypassCap is the sanctioned, logged way to say exactly that.
    bypassCap: { reason: "transactional: password reset link" },
  });

  if (res.outcome === "sent" || res.outcome === "bypassed") return { status: "sent" };
  return { status: "error", error: res.error ?? "Could not send the reset email." };
}

/**
 * The public-form entry point: look the address up and, only if it belongs to
 * an active agent, send. Returns whether a mail went out — but the caller must
 * NOT leak that to the client (existence must stay secret). Any failure is
 * swallowed into a neutral result for the same reason.
 */
export async function processForgotPassword(
  email: string
): Promise<"sent" | "no_account" | "error"> {
  try {
    const agent = await findActiveAgentByEmail(email);
    if (!agent) return "no_account";
    const res = await sendResetEmailToAgent(agent);
    return res.status === "sent" ? "sent" : "error";
  } catch {
    return "error";
  }
}
