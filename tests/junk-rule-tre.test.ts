import { describe, expect, it } from "vitest";
import { firstJunkRuleMatch, junkRuleMatches, type JunkRule } from "@/lib/junk-rules/match";

/**
 * The Running Event (TRE) junk rule — coverage lock.
 *
 * The TRE back-and-forth is trade-show attendee-list spam from senders that
 * rotate domains and freemail addresses faster than any block holds; the one
 * durable signal is the subject. The seeded 0031 rule matched
 * ['the running event', 'tre 2026', 'tre2026', 'running event 2026'] — which
 * MISSED a real variant in production (#1714, "Running Event - TRE®2026
 * Attendees info": no "the" prefix, and the ® breaks every tre/2026 pattern).
 *
 * The live rule was widened to the set below. These tests pin that the widened
 * set catches every TRE variant seen in the inbox AND still passes an ordinary
 * customer subject, using the SAME matcher the inbound/intake/Meta paths call,
 * so a live firing and this test cannot disagree.
 */

// The patterns the production rule now carries (junk_rules, enabled).
const TRE_PATTERNS = ["running event", "tre 2026", "tre2026", "tre®2026"];
const OLD_PATTERNS = ["the running event", "tre 2026", "tre2026", "running event 2026"];

const rule = (patterns: string[]): Pick<JunkRule, "patterns" | "scope"> => ({
  patterns,
  scope: "subject",
});

// Real TRE subjects pulled from the live inbox (one per shape that occurred).
const TRE_SUBJECTS = [
  "The Running Event 2026",
  "The Running Event 2026 - Attendees List",
  "The Running Event - TRE®  2026 Attendees info",
  "Running Event 2026 Dataset",
  "Running Event 2026 Attendees Email List",
  "Pre-Event Outreach Opportunity – TRE 2026",
  "Running Specialty Retailers Email List – TRE 2026",
  "Exclusive Rates for your upcoming stay in TRE (The Running Event)",
  "Running Event - TRE®2026 Attendees info", // #1714 — the one the old rule missed
  "The Running Event 2027 — Attendee List", // a future year: the bare "running event" keeps holding
];

// Ordinary customer mail that must never be junked by this rule.
const CUSTOMER_SUBJECTS = [
  "Order #12345 shipping question",
  "Wholesale enquiry for my store",
  "Problem with my subscription",
  "Where is my refund?",
];

describe("TRE junk rule — widened patterns", () => {
  it("junks every TRE variant seen in the inbox", () => {
    for (const subject of TRE_SUBJECTS) {
      const hit = junkRuleMatches(rule(TRE_PATTERNS), { subject, body: "" });
      expect(hit.matched, `should junk: "${subject}"`).toBe(true);
    }
  });

  it("does NOT junk ordinary customer subjects", () => {
    for (const subject of CUSTOMER_SUBJECTS) {
      const hit = junkRuleMatches(rule(TRE_PATTERNS), { subject, body: "" });
      expect(hit.matched, `should NOT junk: "${subject}"`).toBe(false);
    }
  });

  it("documents the gap the widening closed — the old patterns missed #1714", () => {
    const missed = "Running Event - TRE®2026 Attendees info";
    expect(junkRuleMatches(rule(OLD_PATTERNS), { subject: missed, body: "" }).matched).toBe(false);
    expect(junkRuleMatches(rule(TRE_PATTERNS), { subject: missed, body: "" }).matched).toBe(true);
  });

  it("files a new TRE ticket via the same first-match the ingest path uses", () => {
    const rules: JunkRule[] = [
      {
        id: "tre",
        name: "The Running Event (TRE)",
        patterns: TRE_PATTERNS,
        scope: "subject",
        reason: "trade-show list spam",
        enabled: true,
        position: 0,
      },
    ];
    const hit = firstJunkRuleMatch(rules, {
      subject: "Running Event - TRE®2026 Attendees info",
      body: "",
    });
    expect(hit?.rule.name).toBe("The Running Event (TRE)");
    expect(hit?.pattern).toBe("running event");
  });
});
