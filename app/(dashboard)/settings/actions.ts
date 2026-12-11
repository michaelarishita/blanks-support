"use server";

import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import { disconnectAgent } from "@/lib/google/tokens";
import { deliverPendingMessages } from "@/lib/google/outbound";
import { syncSupportMailbox } from "@/lib/google/inbound";
import { updateCompanySettings } from "@/lib/settings";
import { createAdminClient } from "@/lib/supabase/admin";
import { FIELD_LIMITS, absoluteUrl, hexColor, plainField } from "@/lib/fields";
import { humanizePostgresError } from "@/lib/supabase/errors";
import type { ActionResult } from "@/lib/types";

/** Resolves the caller, and their admin status, from the verified session. */
async function requireAgent() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;

  const { data: me } = await supabase
    .from("agents")
    .select("id, role, is_active")
    .eq("id", user.id)
    .single();
  if (!me?.is_active) return null;

  return { supabase, id: me.id, isAdmin: me.role === "admin" };
}

export async function disconnectGmail() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated" };

  try {
    // An agent can only ever disconnect their own mailbox — the id comes from
    // the verified session, never from the client.
    await disconnectAgent(user.id);
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Could not disconnect" };
  }

  revalidatePath("/settings");
  return { ok: true };
}

export interface FlushResult {
  error?: string;
  attempted: number;
  sent: number;
  failures: { ticketNumber: number | null; error: string }[];
}

const emptyFlush = (error: string): FlushResult => ({
  error,
  attempted: 0,
  sent: 0,
  failures: [],
});

/**
 * Retries every public reply still sitting in queued or failed state — the
 * Phase 1 backlog, plus anything a later outage left behind.
 */
export async function sendQueuedReplies(): Promise<FlushResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return emptyFlush("Not authenticated");

  // This sends mail on behalf of other agents, so keep it to admins.
  const { data: me } = await supabase
    .from("agents")
    .select("role, is_active")
    .eq("id", user.id)
    .single();
  if (me?.role !== "admin" || !me.is_active) {
    return emptyFlush("Only admins can send the queued backlog");
  }

  let result;
  try {
    result = await deliverPendingMessages();
  } catch (e) {
    return emptyFlush(
      e instanceof Error ? e.message : "Could not send queued replies"
    );
  }

  revalidatePath("/settings");
  revalidatePath("/inbox");
  return result;
}

/** Saves the signed-in agent's own signature fields. */
export async function updateSignature(input: {
  name: string;
  title: string;
  phone: string;
  signatureEnabled: boolean;
}): Promise<ActionResult> {
  const me = await requireAgent();
  if (!me) return { error: "Not authenticated" };

  const name = plainField(input.name, FIELD_LIMITS.name);
  if (!name) return { error: "Display name can't be empty" };

  // Writes go through the agent's own client — the agents_update_self policy
  // is what guarantees nobody can edit somebody else's signature.
  const { error } = await me.supabase
    .from("agents")
    .update({
      name,
      title: plainField(input.title, FIELD_LIMITS.title),
      phone: plainField(input.phone, FIELD_LIMITS.phone),
      signature_enabled: Boolean(input.signatureEnabled),
    })
    .eq("id", me.id);
  if (error) return { error: error.message };

  revalidatePath("/settings");
  return { ok: true };
}

/** Saves the shared company block. Admin only — it affects everyone's mail. */
export async function updateCompanyBrand(input: {
  companyName: string;
  website: string;
  websiteLabel: string;
  brandColor: string;
}): Promise<ActionResult> {
  const me = await requireAgent();
  if (!me) return { error: "Not authenticated" };
  if (!me.isAdmin) return { error: "Only admins can change company branding" };

  const companyName = plainField(input.companyName, FIELD_LIMITS.companyName);
  if (!companyName) return { error: "Company name can't be empty" };

  const color = hexColor(input.brandColor);
  if (input.brandColor && !color) {
    return { error: "Brand colour must be a hex value like #f5c518" };
  }

  const website = absoluteUrl(input.website, FIELD_LIMITS.website);
  if (input.website.trim() && !website) {
    return { error: "Website must be a valid URL" };
  }

  try {
    await updateCompanySettings(
      {
        company_name: companyName,
        website,
        website_label:
          plainField(input.websiteLabel, FIELD_LIMITS.websiteLabel) ??
          website?.replace(/^https?:\/\//, "") ??
          null,
        brand_color: color ?? "#f5c518",
      },
      me.id
    );
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Could not save" };
  }

  revalidatePath("/settings");
  return { ok: true };
}

const MAX_LOGO_BYTES = 2 * 1024 * 1024;
// PNG and JPEG only. WebP and AVIF render inconsistently across mail clients,
// and SVG is a scripting vector that many clients strip outright.
const ALLOWED_LOGO_TYPES = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
]);

/** Uploads the email logo to the public `brand` bucket. Admin only. */
export async function uploadBrandLogo(formData: FormData): Promise<ActionResult> {
  const me = await requireAgent();
  if (!me) return { error: "Not authenticated" };
  if (!me.isAdmin) return { error: "Only admins can upload the logo" };

  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return { error: "Choose an image to upload" };
  }
  if (file.size > MAX_LOGO_BYTES) {
    return { error: "Logo must be 2MB or smaller" };
  }

  const extension = ALLOWED_LOGO_TYPES.get(file.type);
  if (!extension) return { error: "Logo must be a PNG or JPEG" };

  // Intrinsic dimensions are measured in the browser and sent along, so the
  // email can carry explicit width/height without an image library here.
  const naturalWidth = Number(formData.get("width")) || 0;
  const naturalHeight = Number(formData.get("height")) || 0;

  // Cap the rendered width for email, preserving aspect ratio.
  const displayWidth = Math.min(naturalWidth || 240, 240);
  const displayHeight =
    naturalWidth && naturalHeight
      ? Math.round((naturalHeight / naturalWidth) * displayWidth)
      : null;

  const admin = createAdminClient();
  // Content-addressed-ish name so a replaced logo isn't served from a stale
  // CDN cache under the old URL.
  const path = `email-logo-${Date.now()}.${extension}`;

  const { error: uploadError } = await admin.storage
    .from("brand")
    .upload(path, file, { contentType: file.type, upsert: true });
  if (uploadError) {
    return {
      error: uploadError.message.includes("Bucket not found")
        ? "The `brand` storage bucket doesn't exist yet — run 0004_brand_storage.sql."
        : uploadError.message,
    };
  }

  const {
    data: { publicUrl },
  } = admin.storage.from("brand").getPublicUrl(path);

  try {
    await updateCompanySettings(
      { logo_url: publicUrl, logo_width: displayWidth, logo_height: displayHeight },
      me.id
    );
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Could not save the logo" };
  }

  revalidatePath("/settings");
  return { ok: true };
}

/** Clears the logo, reverting the signature to its text wordmark. */
export async function removeBrandLogo(): Promise<ActionResult> {
  const me = await requireAgent();
  if (!me) return { error: "Not authenticated" };
  if (!me.isAdmin) return { error: "Only admins can change the logo" };

  try {
    await updateCompanySettings({ logo_url: null, logo_height: null }, me.id);
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Could not remove the logo" };
  }

  revalidatePath("/settings");
  return { ok: true };
}

/** Runs an inbound sync on demand. Used by "Check mail now" in Settings. */
export async function checkMailNow() {
  const me = await requireAgent();
  if (!me) {
    return {
      checked: 0,
      created: 0,
      appended: 0,
      junked: 0,
      skipped: {},
      ruleHits: {},
      failures: [],
      error: "Not authenticated",
    };
  }

  const result = await syncSupportMailbox();
  revalidatePath("/settings");
  revalidatePath("/inbox");
  return result;
}


/** Mutes or unmutes assignment/reminder/escalation email for this agent. */
export async function setNotificationsEnabled(enabled: boolean): Promise<ActionResult> {
  const me = await requireAgent();
  if (!me) return { error: "Not authenticated" };

  const { error } = await me.supabase
    .from("agents")
    .update({ notifications_enabled: Boolean(enabled) })
    .eq("id", me.id);
  if (error) {
    return { error: humanizePostgresError(error, "Could not save that preference.") };
  }

  revalidatePath("/settings");
  return { ok: true };
}


/**
 * Opts this agent in or out of the daily unassigned digest.
 *
 * A separate preference from the two above, for the same reason they are
 * separate from each other: this one is not about a ticket at all, it is about
 * the QUEUE. Somebody who wants their own assignments and nothing else may
 * still want to know when nine tickets are sitting unclaimed.
 */
export async function setWatchUnassignedDigest(
  enabled: boolean
): Promise<ActionResult> {
  const me = await requireAgent();
  if (!me) return { error: "Not authenticated" };

  const { error } = await me.supabase
    .from("agents")
    .update({ watch_unassigned_digest: Boolean(enabled) })
    .eq("id", me.id);
  if (error) {
    return { error: humanizePostgresError(error, "Could not save that preference.") };
  }

  revalidatePath("/settings");
  return { ok: true };
}


/**
 * The one cadence setting (Prompt 34): immediate / daily / off.
 *
 * Writes `notification_frequency`, and keeps the legacy `notifications_enabled`
 * boolean in sync (off ⇔ false) so anything still reading it agrees. This is
 * the setting that replaces the old "email me when assigned" checkbox.
 */
export async function setNotificationCadence(
  cadence: "immediate" | "daily" | "off"
): Promise<ActionResult> {
  const me = await requireAgent();
  if (!me) return { error: "Not authenticated" };
  if (!["immediate", "daily", "off"].includes(cadence)) {
    return { error: "Unknown cadence." };
  }

  const { error } = await me.supabase
    .from("agents")
    .update({
      notification_frequency: cadence,
      notifications_enabled: cadence !== "off",
    })
    .eq("id", me.id);
  if (error) {
    return { error: humanizePostgresError(error, "Could not save that preference.") };
  }

  revalidatePath("/settings");
  return { ok: true };
}

/**
 * Sends the caller their digest RIGHT NOW, on demand — regardless of hour or
 * whether it already ran today, and always delivers (even on a quiet day) so
 * the plumbing and format can be confirmed. Does not touch the scheduled
 * last-run tracking.
 */
export async function sendTestDigest(): Promise<
  ActionResult & { outcome?: "sent" | "empty" | "failed" }
> {
  const me = await requireAgent();
  if (!me) return { error: "Not authenticated" };

  const { sendDigestNow } = await import("@/lib/notifications/digest");
  const res = await sendDigestNow(me.id);
  if (res.outcome === "failed") {
    return { error: res.error ?? "Could not send the digest." };
  }
  return { ok: true, outcome: res.outcome };
}

/** The hour (0–23, Arizona time) the daily digest is sent. */
export async function setDigestHour(hour: number): Promise<ActionResult> {
  const me = await requireAgent();
  if (!me) return { error: "Not authenticated" };
  const h = Math.trunc(hour);
  if (!Number.isFinite(h) || h < 0 || h > 23) {
    return { error: "Pick an hour between 0 and 23." };
  }

  const { error } = await me.supabase
    .from("agents")
    .update({ digest_hour: h })
    .eq("id", me.id);
  if (error) {
    return { error: humanizePostgresError(error, "Could not save the digest time.") };
  }

  revalidatePath("/settings");
  return { ok: true };
}

/** Opts this agent in or out of the every-new-ticket firehose. */
export async function setWatchNewTickets(enabled: boolean): Promise<ActionResult> {
  const me = await requireAgent();
  if (!me) return { error: "Not authenticated" };

  const { error } = await me.supabase
    .from("agents")
    .update({ watch_new_tickets: Boolean(enabled) })
    .eq("id", me.id);
  if (error) {
    return { error: humanizePostgresError(error, "Could not save that preference.") };
  }

  revalidatePath("/settings");
  return { ok: true };
}

/** Valid channels the Open-view filter may name. */
const CHANNELS = ["web_form", "email", "instagram", "messenger"] as const;

/**
 * The per-agent Open-view channel filter. NULL means "all channels" — so a
 * selection of all four (or, defensively, none) is stored as NULL to keep the
 * meaning and the default identical. Writes for the caller only; nobody else's
 * queue changes.
 */
export async function setOpenChannels(channels: string[]): Promise<ActionResult> {
  const me = await requireAgent();
  if (!me) return { error: "Not authenticated" };

  const valid = [...new Set(channels)].filter((c) =>
    (CHANNELS as readonly string[]).includes(c)
  );
  // All channels selected == the default == "no filter". Store NULL for both so
  // the Open view behaves identically whether you've never touched it or
  // re-ticked everything.
  const value = valid.length === 0 || valid.length === CHANNELS.length ? null : valid;

  const { error } = await me.supabase
    .from("agents")
    .update({ open_channels: value })
    .eq("id", me.id);
  if (error) {
    return { error: humanizePostgresError(error, "Could not save that filter.") };
  }
  revalidatePath("/inbox");
  revalidatePath("/settings");
  return { ok: true };
}

/** Turns the desktop hover preview on or off for the caller. */
export async function setHoverPreview(enabled: boolean): Promise<ActionResult> {
  const me = await requireAgent();
  if (!me) return { error: "Not authenticated" };

  const { error } = await me.supabase
    .from("agents")
    .update({ hover_preview: Boolean(enabled) })
    .eq("id", me.id);
  if (error) {
    return { error: humanizePostgresError(error, "Could not save that preference.") };
  }
  revalidatePath("/inbox");
  revalidatePath("/settings");
  return { ok: true };
}


/**
 * The INTERNAL label — what teammates see in the dashboard. Deliberately a
 * separate action from the signature, so the two can't be edited as if they
 * were one field.
 */
export async function updateDisplayName(displayName: string): Promise<ActionResult> {
  const me = await requireAgent();
  if (!me) return { error: "Not authenticated" };

  const cleaned = plainField(displayName, FIELD_LIMITS.name);
  if (!cleaned) return { error: "Display name can't be empty" };

  const { error } = await me.supabase
    .from("agents")
    .update({ display_name: cleaned })
    .eq("id", me.id);
  if (error) {
    return { error: humanizePostgresError(error, "Could not save your display name.") };
  }

  revalidatePath("/settings");
  revalidatePath("/inbox");
  return { ok: true };
}


/**
 * Puts a quarantined message back in the queue.
 *
 * The counterpart to giving up on it. Without a way back, quarantine is a
 * deletion with extra steps — and the whole justification for skipping a
 * message was that a person could still come and look at it.
 */
export async function releaseQuarantinedMessage(
  gmailMessageId: string
): Promise<{ error?: string }> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Not signed in." };

  const { data: agent } = await supabase
    .from("agents")
    .select("id")
    .eq("id", user.id)
    .maybeSingle();

  const { releaseQuarantined } = await import("@/lib/inbound/quarantine");
  const result = await releaseQuarantined(gmailMessageId, agent?.id ?? null);
  if (result.error) return result;

  revalidatePath("/settings");
  return {};
}


/**
 * Silences an alert kind. Optional expiry in hours; omitted means indefinite.
 *
 * Exists because the only way to stop a known alarm used to be a deploy —
 * which turned an in-progress condition into 127 notifications, and required
 * the one mechanism that was itself broken at the time.
 */
export async function setAlertMute(
  kind: string,
  hours: number | null,
  reason: string
): Promise<ActionResult> {
  const me = await requireAgent();
  if (!me) return { error: "Not authenticated" };

  const { muteAlert } = await import("@/lib/alerts");
  const result = await muteAlert({
    kind,
    agentId: me.id,
    expiresAt: hours ? new Date(Date.now() + hours * 3_600_000).toISOString() : null,
    reason: reason.trim().slice(0, 200) || null,
  });
  if (result.error) {
    return { error: `Could not mute that alert: ${result.error}` };
  }

  revalidatePath("/settings");
  revalidatePath("/inbox");
  return { ok: true };
}

/**
 * Emails a password-reset link to a teammate. Admin only — it mints a
 * credential for someone else's account, so it must never be reachable by a
 * regular agent. Goes through the exact same path as the public "Forgot
 * password?" form (lib/auth/password-reset), so the two can't diverge.
 *
 * The result reflects what ACTUALLY happened: a failure to generate or send is
 * surfaced, not swallowed, because the admin is watching to confirm it went.
 * The link itself is never returned or logged — it only ever reaches the
 * teammate's inbox.
 */
export async function sendAgentPasswordReset(
  agentId: string
): Promise<ActionResult> {
  const me = await requireAgent();
  if (!me) return { error: "Not authenticated" };
  if (!me.isAdmin) return { error: "Only admins can send password resets" };

  // Resolve the target through the service-role client and from the id alone —
  // never trust an email handed over by the browser.
  const admin = createAdminClient();
  const { data: target, error } = await admin
    .from("agents")
    .select("id, email, name, is_active")
    .eq("id", agentId)
    .maybeSingle();
  if (error) return { error: "Could not look up that teammate." };
  if (!target) return { error: "No such teammate." };
  if (target.is_active === false) {
    return { error: "That account is deactivated — reactivate it first." };
  }

  const { sendResetEmailToAgent } = await import("@/lib/auth/password-reset");
  const res = await sendResetEmailToAgent({
    id: target.id as string,
    email: target.email as string,
    name: target.name as string | null,
  });
  if (res.status !== "sent") {
    return { error: res.error || "Could not send the reset email." };
  }
  return { ok: true };
}

/** Lets a kind alarm again. */
export async function clearAlertMute(kind: string): Promise<ActionResult> {
  const me = await requireAgent();
  if (!me) return { error: "Not authenticated" };

  const { unmuteAlert } = await import("@/lib/alerts");
  const result = await unmuteAlert(kind);
  if (result.error) {
    return { error: `Could not unmute that alert: ${result.error}` };
  }

  revalidatePath("/settings");
  revalidatePath("/inbox");
  return { ok: true };
}
