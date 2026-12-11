import { createClient } from "@/lib/supabase/server";
import { redirect } from "next/navigation";
import Link from "next/link";
import GmailConnect from "@/components/GmailConnect";
import QueuedReplies from "@/components/QueuedReplies";
import SignatureEditor from "@/components/SignatureEditor";
import CompanyBrandEditor from "@/components/CompanyBrandEditor";
import QuarantinedMessages from "@/components/QuarantinedMessages";
import { readQuarantined } from "@/lib/inbound/quarantine";
import ReconcileStatus, { type ReconcileSummary } from "@/components/ReconcileStatus";
import MessengerStatus from "@/components/MessengerStatus";
import InstagramStatus from "@/components/InstagramStatus";
import { readMetaHealth } from "@/lib/meta/health";
import AlertMutes, { type MuteRow } from "@/components/AlertMutes";
import { getSettingsBlob } from "@/lib/settings";
import CheckMailNow from "@/components/CheckMailNow";
import IgnoredSenderList from "@/components/IgnoredSenderList";
import NotificationToggle from "@/components/NotificationToggle";
import HoverPreviewToggle from "@/components/HoverPreviewToggle";
import ProfileEditor from "@/components/ProfileEditor";
import TeamPasswordResets, { type TeamMember } from "@/components/TeamPasswordResets";
import { getCompanySettings } from "@/lib/settings";
import { readIgnoredSenders } from "@/lib/senders/ignored";
import { scoreAgainstCorrections } from "@/lib/inbound/harness";
import ClassifierScore from "@/components/ClassifierScore";
import {
  getConnectionForAgent,
  getSupportInboxConnection,
} from "@/lib/google/tokens";

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{
    connected?: string;
    error?: string;
    mismatch?: string;
    expected?: string;
  }>;
}) {
  const params = await searchParams;
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const { data: me } = await supabase
    .from("agents")
    .select(
      "id, name, display_name, email, role, gmail_connected, title, phone, signature_enabled, notifications_enabled, watch_new_tickets, watch_unassigned_digest, hover_preview"
    )
    .eq("id", user.id)
    .single();

  // The cadence columns arrive with 0028 — read in a SEPARATE query so the whole
  // Settings page doesn't break in the window between this code deploying and
  // the migration being applied by hand. Falls back to the legacy boolean.
  let cadence: "immediate" | "daily" | "off" =
    me?.notifications_enabled === false ? "off" : "immediate";
  let digestHour = 8;
  let digestLastRunAt: string | null = null;
  let digestLastOutcome: "sent" | "empty" | null = null;
  {
    const cadenceRes = await supabase
      .from("agents")
      .select("notification_frequency, digest_hour, digest_last_run_at, digest_last_outcome")
      .eq("id", user.id)
      .maybeSingle();
    const row = cadenceRes.data as
      | {
          notification_frequency?: "immediate" | "daily" | "off" | null;
          digest_hour?: number | null;
          digest_last_run_at?: string | null;
          digest_last_outcome?: "sent" | "empty" | null;
        }
      | null;
    if (!cadenceRes.error && row) {
      if (row.notification_frequency) cadence = row.notification_frequency;
      if (typeof row.digest_hour === "number") digestHour = row.digest_hour;
      digestLastRunAt = row.digest_last_run_at ?? null;
      digestLastOutcome = row.digest_last_outcome ?? null;
    }
  }

  const configured = Boolean(
    process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
  );
  // Read from config rather than hardcoded: which mailbox is "the support
  // mailbox" is a deployment decision, and it has already changed once.
  const supportAddress = process.env.SUPPORT_EMAIL ?? "the support mailbox";

  // Token rows are admin-only under RLS, so these go through the service-role
  // client on the server. Only the account address ever reaches the browser.
  const company = await getCompanySettings();
  const connection = await getConnectionForAgent(user.id);
  const supportInbox = me?.role === "admin" ? await getSupportInboxConnection() : null;
  // Admin-only, like the mailbox block it sits in. The error is carried
  // through rather than collapsed: "nothing is stuck" and "we could not check"
  // are opposite claims and only one of them is reassuring.
  const quarantined =
    me?.role === "admin" ? await readQuarantined() : { rows: [], error: null };
  /**
   * Muted alert kinds, with how many times each has fired WHILE muted —
   * the number that proves a mute silenced the email and not the evidence.
   */
  const alertMutes: MuteRow[] = [];
  if (me?.role === "admin") {
    const { readAlertMutes } = await import("@/lib/alerts");
    const { createAdminClient } = await import("@/lib/supabase/admin");
    const admin = createAdminClient();
    const mutes = await readAlertMutes();
    for (const mute of mutes.values()) {
      const { data } = await admin
        .from("system_alerts")
        .select("occurrence_count")
        .eq("kind", mute.kind)
        .order("last_seen_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      alertMutes.push({
        kind: mute.kind,
        expiresAt: mute.expiresAt,
        reason: mute.reason,
        indefinite: mute.indefinite,
        occurrences: (data?.occurrence_count as number | undefined) ?? null,
      });
    }
  }

  const lastReconcile =
    me?.role === "admin"
      ? (((await getSettingsBlob()).inbound_last_reconcile as ReconcileSummary | undefined) ??
        null)
      : null;
  // Read once (admin-only, since the panels live in the admin section) and hand
  // the same snapshot to both the Messenger and Instagram panels — one Settings
  // load is not two rounds of Graph calls.
  const metaHealth = me?.role === "admin" ? await readMetaHealth() : null;
  const ignored = await readIgnoredSenders();
  // The classifier's current precision/recall against the corrections corpus —
  // the number that must be checked before any future rule change ships.
  const classifierScore =
    me?.role === "admin" ? await scoreAgainstCorrections() : null;

  const { count: pendingCount } = await supabase
    .from("messages")
    .select("id", { count: "exact", head: true })
    .eq("direction", "outbound")
    .eq("type", "public")
    .in("delivery_status", ["queued", "failed"]);

  // null distinguishes "the migration hasn't been run" from "no rules are on",
  // which look identical as a zero and mean entirely different things.
  const { count: ruleCount, error: rulesError } = await supabase
    .from("rules")
    .select("id", { count: "exact", head: true })
    .eq("enabled", true);
  const liveRuleCount = rulesError ? null : (ruleCount ?? 0);

  // null = migration not applied; 0 = none enabled. Same distinction as rules.
  const { count: junkRuleCount, error: junkRulesError } = await supabase
    .from("junk_rules")
    .select("id", { count: "exact", head: true })
    .eq("enabled", true);
  const liveJunkRuleCount = junkRulesError ? null : (junkRuleCount ?? 0);

  // The team roster, for the admin-only password-reset controls. Read through
  // the service-role client so the full set (and each email) is available
  // regardless of how agents' RLS select policy is scoped.
  let teamMembers: TeamMember[] = [];
  if (me?.role === "admin") {
    const { createAdminClient } = await import("@/lib/supabase/admin");
    const admin = createAdminClient();
    const { data } = await admin
      .from("agents")
      .select("id, name, display_name, email, role, is_active")
      .order("name", { ascending: true });
    teamMembers = (data ?? []) as TeamMember[];
  }

  return (
    <div className="mx-auto max-w-3xl px-8 py-10">
      <h1 className="text-2xl font-bold">Settings</h1>
      <p className="mt-1 text-sm text-gray-500">
        Signed in as {me?.name} · {me?.email}
      </p>

      {params.connected && (
        <div className="mt-6 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          Gmail connected as <span className="font-semibold">{params.connected}</span>.
        </div>
      )}
      {params.mismatch && (
        <div className="mt-6 rounded-lg border border-danger-border bg-danger-bg px-4 py-3 text-sm text-danger-text">
          <p className="font-semibold">
            Not connected — that isn&apos;t the support mailbox.
          </p>
          <p className="mt-1">
            You signed in as{" "}
            <span className="font-mono text-mono">{params.mismatch}</span>, but
            SUPPORT_EMAIL is{" "}
            <span className="font-mono text-mono">{params.expected}</span>.
            Inbound mail is read from SUPPORT_EMAIL, so connecting this account
            would mean customer email is never picked up — silently, with
            nothing erroring.
          </p>
          <p className="mt-2">
            Connect again and choose{" "}
            <span className="font-mono text-mono">{params.expected}</span>, or
            change SUPPORT_EMAIL if this account is genuinely the right one.
          </p>
          <a
            href="/api/google/connect?mode=support&allowMismatch=1"
            className="mt-3 inline-block rounded-md border border-danger-border px-3 py-1.5 text-xs font-semibold hover:bg-danger-bg"
          >
            I know — connect {params.mismatch} anyway
          </a>
        </div>
      )}

      {params.error && (
        <div className="mt-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {params.error}
        </div>
      )}

      <section className="mt-8 rounded-xl border border-gray-200 bg-white p-6">
        <h2 className="text-sm font-bold uppercase tracking-wide text-gray-500">
          Your profile
        </h2>
        <p className="mb-4 mt-1 text-sm text-gray-600">
          How your teammates see you inside this dashboard. Customers never see
          this — the name on your outbound email is set under Signature.
        </p>
        {me && (
          <ProfileEditor
            displayName={me.display_name ?? me.name}
            signatureName={me.name}
          />
        )}
      </section>

      <section className="mt-6 rounded-xl border border-gray-200 bg-white p-6">
        <h2 className="text-sm font-bold uppercase tracking-wide text-gray-500">
          Your Gmail
        </h2>
        <p className="mb-4 mt-1 text-sm text-gray-600">
          Connect your work Gmail so your public replies are delivered as real
          email, sent from your own address.
        </p>
        <GmailConnect
          connectedAs={connection?.account_ref ?? null}
          configured={configured}
        />
      </section>

      <section className="mt-6 rounded-xl border border-gray-200 bg-white p-6">
        <h2 className="text-sm font-bold uppercase tracking-wide text-gray-500">
          Signature
        </h2>
        <p className="mb-4 mt-1 text-sm text-gray-600">
          Appended to your outbound email when it&apos;s sent, so edits apply to
          future mail without changing what&apos;s already in a thread.
        </p>
        {me && (
          <SignatureEditor
            agent={{
              name: me.name,
              title: me.title ?? null,
              phone: me.phone ?? null,
              signature_enabled: me.signature_enabled ?? true,
            }}
            company={company}
          />
        )}
      </section>

      <section className="mt-6 rounded-xl border border-gray-200 bg-white p-6">
        <h2 className="text-sm font-bold uppercase tracking-wide text-gray-500">
          Notifications
        </h2>
        <p className="mb-4 mt-1 text-sm text-gray-600">
          How often we email you: as each thing happens, once a day as a
          digest, or not at all. Covers assignments, reminders, and escalation
          chasers.
        </p>
        <NotificationToggle
          cadence={cadence}
          digestHour={digestHour}
          digestLastRunAt={digestLastRunAt}
          digestLastOutcome={digestLastOutcome}
          watchNewTickets={me?.watch_new_tickets === true}
          watchUnassignedDigest={me?.watch_unassigned_digest === true}
        />
        <div className="mt-4 border-t border-gray-200 pt-4">
          <HoverPreviewToggle enabled={me?.hover_preview === true} />
        </div>
      </section>

      {me?.role === "admin" && (
        <section className="mt-6 rounded-xl border border-gray-200 bg-white p-6">
          <h2 className="text-sm font-bold uppercase tracking-wide text-gray-500">
            Company branding
          </h2>
          <p className="mb-4 mt-1 text-sm text-gray-600">
            Shared across everyone&apos;s signature. Admin-only, so one agent
            can&apos;t break brand consistency for the team.
          </p>
          <CompanyBrandEditor company={company} />
        </section>
      )}

      {me?.role === "admin" && (
        <section className="mt-6 rounded-xl border border-gray-200 bg-white p-6">
          <h2 className="text-sm font-bold uppercase tracking-wide text-gray-500">
            Team
          </h2>
          <p className="mb-4 mt-1 text-sm text-gray-600">
            Send a teammate a password-reset link. It goes to their own inbox,
            works once, and expires in an hour — you never see or set their
            password. New accounts are still created in Supabase.
          </p>
          <TeamPasswordResets members={teamMembers} />
        </section>
      )}

      {me?.role === "admin" && (
        <section className="mt-6 rounded-xl border border-gray-200 bg-white p-6">
          <h2 className="text-sm font-bold uppercase tracking-wide text-gray-500">
            Routing rules
          </h2>
          <p className="mb-4 mt-1 text-sm text-gray-600">
            Assign, tag, prioritise or auto-reply automatically as tickets
            arrive. Every rule can be tested against recent tickets before it
            goes live, and every firing is recorded on the ticket.
          </p>
          <div className="flex items-center justify-between gap-4">
            <span className="text-sm text-gray-500">
              {liveRuleCount === null
                ? "Run 0011_rules.sql to enable routing."
                : `${liveRuleCount} rule${liveRuleCount === 1 ? "" : "s"} live`}
            </span>
            <Link
              href="/settings/rules"
              className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50"
            >
              Manage rules
            </Link>
          </div>
        </section>
      )}

      {me?.role === "admin" && (
        <section className="mt-6 rounded-xl border border-gray-200 bg-white p-6">
          <h2 className="text-sm font-bold uppercase tracking-wide text-gray-500">
            Junk rules
          </h2>
          <p className="mb-4 mt-1 text-sm text-gray-600">
            File matching new tickets straight to Junk by a subject phrase — for
            senders who rotate domains faster than a block can keep up. Dry-run
            before enabling; enabling is refused if it would re-junk anyone a
            human marked &ldquo;not spam&rdquo;.
          </p>
          <div className="flex items-center justify-between gap-4">
            <span className="text-sm text-gray-500">
              {liveJunkRuleCount === null
                ? "Run 0031_junk_rules.sql to enable junk rules."
                : `${liveJunkRuleCount} rule${liveJunkRuleCount === 1 ? "" : "s"} live`}
            </span>
            <Link
              href="/settings/junk-rules"
              className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50"
            >
              Manage junk rules
            </Link>
          </div>
        </section>
      )}

      <section className="mt-6 rounded-xl border border-gray-200 bg-white p-6">
        <h2 className="text-sm font-bold uppercase tracking-wide text-gray-500">
          Ignored senders
        </h2>
        <p className="mb-4 mt-1 text-sm text-gray-600">
          Mail from these never creates a ticket. Add them from the ticket they
          wrote — &ldquo;Never ticket this sender again&rdquo; under the
          customer. Removing one takes effect on the next sync.
        </p>
        <IgnoredSenderList entries={ignored.entries} error={ignored.error} />
      </section>

      {me?.role === "admin" && classifierScore && (
        <section className="mt-6 rounded-xl border border-gray-200 bg-white p-6">
          <h2 className="text-sm font-bold uppercase tracking-wide text-gray-500">
            Spam classifier
          </h2>
          <p className="mb-4 mt-1 text-sm text-gray-600">
            How the current classifier scores against every &ldquo;Not
            spam&rdquo; / &ldquo;Mark as spam&rdquo; correction the team has made
            — the labelled set. A false positive is a customer junked; a false
            negative is spam that reached the inbox. No rule change should ship
            without re-checking these.
          </p>
          <ClassifierScore report={classifierScore} />
        </section>
      )}

      {me?.role === "admin" && (
        <section className="mt-6 rounded-xl border border-gray-200 bg-white p-6">
          <h2 className="text-sm font-bold uppercase tracking-wide text-gray-500">
            Pending replies
          </h2>
          <p className="mb-4 mt-1 text-sm text-gray-600">
            Replies written before Gmail was connected, plus any that failed to
            send. Retrying is safe — anything already sent is skipped.
          </p>
          <QueuedReplies pendingCount={pendingCount ?? 0} />
        </section>
      )}

      {me?.role === "admin" && (
        <section className="mt-6 rounded-xl border border-gray-200 bg-white p-6">
          <h2 className="text-sm font-bold uppercase tracking-wide text-gray-500">
            Support mailbox
          </h2>
          <p className="mb-3 mt-1 text-sm text-gray-600">
            The shared inbox that incoming customer email is pulled from.
            Connect it once, as an admin.
          </p>
          <div className="mb-4 rounded-md border border-info-border bg-info-bg px-3 py-2 text-sm text-info-text">
            Sign in as{" "}
            <span className="font-mono text-mono font-semibold">
              {supportAddress}
            </span>{" "}
            — not your own account. This is the address SUPPORT_EMAIL points
            at, and it&apos;s the only mailbox inbound email is read from.
            Connecting a different account is refused unless you confirm it.
          </div>
          {supportInbox ? (
            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-2 text-sm">
                <span className="inline-block h-2 w-2 rounded-full bg-emerald-500" />
                <span className="text-gray-700">
                  Connected as{" "}
                  <span className="font-semibold">{supportInbox.account_ref}</span>
                </span>
              </div>
              <a
                href="/api/google/connect?mode=support"
                className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50"
              >
                Reconnect
              </a>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-2 text-sm text-gray-500">
                <span className="inline-block h-2 w-2 rounded-full bg-gray-300" />
                Not connected — inbound email won&apos;t create tickets yet.
              </div>
              <a
                href="/api/google/connect?mode=support"
                className={`rounded-lg px-4 py-2 text-sm font-semibold ${
                  configured
                    ? "bg-gray-900 text-white hover:bg-gray-700"
                    : "pointer-events-none bg-gray-200 text-gray-400"
                }`}
              >
                Connect {supportAddress}
              </a>
            </div>
          )}

          <div className="mt-4 border-t border-gray-200 pt-4">
            <CheckMailNow connected={Boolean(supportInbox)} />
          </div>

          <div className="mt-4 border-t border-gray-200 pt-4">
            <h3 className="mb-2 text-sm font-semibold text-gray-700">
              Muted alerts
            </h3>
            <AlertMutes mutes={alertMutes} />
          </div>

          <div className="mt-4 border-t border-gray-200 pt-4">
            <h3 className="mb-2 text-sm font-semibold text-gray-700">
              Facebook Messenger
            </h3>
            {metaHealth && <MessengerStatus health={metaHealth} />}
          </div>

          <div className="mt-4 border-t border-gray-200 pt-4">
            <h3 className="mb-2 text-sm font-semibold text-gray-700">
              Instagram
            </h3>
            {metaHealth && <InstagramStatus health={metaHealth} />}
          </div>

          <div className="mt-4 border-t border-gray-200 pt-4">
            <h3 className="mb-2 text-sm font-semibold text-gray-700">
              Reconciliation
            </h3>
            <ReconcileStatus last={lastReconcile} />
          </div>

          <div className="mt-4 border-t border-gray-200 pt-4">
            <h3 className="mb-2 text-sm font-semibold text-gray-700">
              Quarantined mail
            </h3>
            <QuarantinedMessages rows={quarantined.rows} error={quarantined.error} />
          </div>
        </section>
      )}
    </div>
  );
}
