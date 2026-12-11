import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRateLimiter } from "@/lib/rate-limit";
import { DEFAULT_COMPANY } from "@/lib/email/template";

// ---- Mocks for the send path ----------------------------------------------
// password-reset.ts reaches the service-role client (agent lookup + recovery
// link), the delivery chokepoint, and the company settings. Fake all three at
// the edges so we can assert the behaviour between them.

const generateLink = vi.fn();
let agentRow: Record<string, unknown> | null = null;

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: agentRow, error: null }),
        }),
      }),
    }),
    auth: { admin: { generateLink } },
  }),
}));

const sendTeamEmail = vi.fn();
vi.mock("@/lib/notifications/delivery", () => ({
  sendTeamEmail: (...args: unknown[]) => sendTeamEmail(...args),
}));

vi.mock("@/lib/settings", () => ({
  getCompanySettings: async () => ({ ...DEFAULT_COMPANY, company_name: "Blank's" }),
}));

import {
  validateNewPassword,
  MIN_PASSWORD_LENGTH,
  buildResetEmail,
  forgotPasswordAllowed,
  processForgotPassword,
  resetRedirectUrl,
  type ResetAgent,
} from "@/lib/auth/password-reset";

const TEST_LINK =
  "https://project.supabase.co/auth/v1/verify?token=SUPERSECRETTOKEN123&type=recovery&redirect_to=https://support.blankssportsnutrition.com/reset-password";

const AGENT: ResetAgent = { id: "a1", email: "sam@blankssportsnutrition.com", name: "Sam Carter" };

beforeEach(() => {
  generateLink.mockReset();
  sendTeamEmail.mockReset();
  agentRow = null;
  generateLink.mockResolvedValue({
    data: { properties: { action_link: TEST_LINK, hashed_token: "HASHEDSECRET123" } },
    error: null,
  });
  sendTeamEmail.mockResolvedValue({ outcome: "bypassed" });
});

describe("validateNewPassword", () => {
  it(`rejects fewer than ${MIN_PASSWORD_LENGTH} characters`, () => {
    expect(validateNewPassword("short", "short")).toMatch(/at least/i);
    expect(validateNewPassword("a".repeat(MIN_PASSWORD_LENGTH - 1), "a".repeat(MIN_PASSWORD_LENGTH - 1)))
      .toMatch(/at least/i);
  });

  it("rejects a mismatch even when long enough", () => {
    expect(validateNewPassword("a".repeat(14), "a".repeat(14) + "b")).toMatch(/match/i);
  });

  it("accepts a long enough matching pair", () => {
    expect(validateNewPassword("a".repeat(MIN_PASSWORD_LENGTH), "a".repeat(MIN_PASSWORD_LENGTH)))
      .toBeNull();
  });
});

describe("buildResetEmail", () => {
  it("puts the link in both rendered bodies", () => {
    const mail = buildResetEmail(AGENT, TEST_LINK, { ...DEFAULT_COMPANY, company_name: "Blank's" });
    expect(mail.bodyHtml).toContain(TEST_LINK.replace(/&/g, "&amp;"));
    expect(mail.bodyText).toContain(TEST_LINK);
  });

  it("NEVER puts the link or its token in the ledger line", () => {
    const mail = buildResetEmail(AGENT, TEST_LINK, { ...DEFAULT_COMPANY, company_name: "Blank's" });
    expect(mail.ledgerBodyText).not.toContain("SUPERSECRETTOKEN123");
    expect(mail.ledgerBodyText).not.toContain(TEST_LINK);
    expect(mail.ledgerBodyText.toLowerCase()).toContain("not stored");
  });

  it("greets by first name and names the company in the subject", () => {
    const mail = buildResetEmail(AGENT, TEST_LINK, { ...DEFAULT_COMPANY, company_name: "Blank's" });
    expect(mail.bodyText).toContain("Hi Sam,");
    expect(mail.subject).toContain("Blank's");
  });
});

describe("resetRedirectUrl", () => {
  it("points at /reset-password on the configured site", () => {
    expect(resetRedirectUrl()).toMatch(/\/reset-password$/);
    expect(resetRedirectUrl()).not.toContain("//reset-password"); // no double slash
  });
});

describe("forgotPasswordAllowed", () => {
  it("blocks a single email after its budget, and keeps asking the IP limiter", () => {
    const email = createRateLimiter(3, 60_000);
    const ip = createRateLimiter(15, 60_000);
    const call = () => forgotPasswordAllowed(email, ip, "sam@x.com", "1.1.1.1");
    expect(call()).toBe(true);
    expect(call()).toBe(true);
    expect(call()).toBe(true);
    expect(call()).toBe(false); // 4th over the per-email budget
  });

  it("blocks one IP across many distinct emails", () => {
    const email = createRateLimiter(3, 60_000);
    const ip = createRateLimiter(15, 60_000);
    for (let i = 0; i < 15; i++) {
      expect(forgotPasswordAllowed(email, ip, `u${i}@x.com`, "9.9.9.9")).toBe(true);
    }
    expect(forgotPasswordAllowed(email, ip, "u15@x.com", "9.9.9.9")).toBe(false);
  });
});

describe("processForgotPassword", () => {
  it("sends only for an existing active agent, as a capped-bypass transactional email with a redacted ledger", async () => {
    agentRow = { id: "a1", email: AGENT.email, name: AGENT.name, is_active: true };

    const result = await processForgotPassword(AGENT.email);
    expect(result).toBe("sent");

    expect(generateLink).toHaveBeenCalledTimes(1);
    expect(generateLink.mock.calls[0][0]).toMatchObject({ type: "recovery", email: AGENT.email });

    expect(sendTeamEmail).toHaveBeenCalledTimes(1);
    const arg = sendTeamEmail.mock.calls[0][0];
    expect(arg.kind).toBe("password_reset");
    expect(arg.recipientEmail).toBe(AGENT.email);
    expect(arg.bypassCap?.reason).toMatch(/transactional/i);
    expect(arg.extraHeaders?.["Auto-Submitted"]).toBe("auto-generated");
    // The emailed link points at our own /reset-password and carries the
    // one-time token_hash (no dependency on Supabase's redirect allow-list).
    expect(arg.bodyText).toContain("/reset-password?token_hash=HASHEDSECRET123&type=recovery");
    // The token_hash is itself a credential and must stay out of the ledger.
    expect(arg.ledgerBodyText).not.toContain("HASHEDSECRET123");
  });

  it("says no_account and sends NOTHING for an unknown address", async () => {
    agentRow = null;
    const result = await processForgotPassword("ghost@nowhere.com");
    expect(result).toBe("no_account");
    expect(generateLink).not.toHaveBeenCalled();
    expect(sendTeamEmail).not.toHaveBeenCalled();
  });

  it("does not send for a deactivated agent", async () => {
    agentRow = { id: "a1", email: AGENT.email, name: AGENT.name, is_active: false };
    const result = await processForgotPassword(AGENT.email);
    expect(result).toBe("no_account");
    expect(sendTeamEmail).not.toHaveBeenCalled();
  });
});
