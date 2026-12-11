// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, cleanup, screen, fireEvent, waitFor } from "@testing-library/react";

/**
 * The one-time recovery token must be spent ON SUBMIT, never on page load.
 *
 * Email security appliances and link previewers fetch the URL (and some run its
 * JavaScript) before the human clicks. If /reset-password verified the token on
 * load, a scanner would burn it and the real person would land on "already
 * used". So: loading the page — any number of times — must NOT call verifyOtp;
 * only submitting the new password may.
 */

const verifyOtp = vi.fn();
const updateUser = vi.fn();
const signOut = vi.fn();
const setSession = vi.fn();
const exchangeCodeForSession = vi.fn();

vi.mock("@supabase/ssr", () => ({
  createBrowserClient: () => ({
    auth: { verifyOtp, updateUser, signOut, setSession, exchangeCodeForSession },
  }),
}));

const ResetPasswordPage = (await import("@/app/reset-password/page")).default;

function land(url: string) {
  window.history.replaceState({}, "", url);
}
const LINK = "/reset-password?token_hash=TH_ABC&type=recovery";
const GOOD = "a".repeat(14);

beforeEach(() => {
  verifyOtp.mockReset().mockResolvedValue({ data: {}, error: null });
  updateUser.mockReset().mockResolvedValue({ data: {}, error: null });
  signOut.mockReset().mockResolvedValue({ error: null });
  setSession.mockReset().mockResolvedValue({ data: {}, error: null });
  exchangeCodeForSession.mockReset().mockResolvedValue({ data: {}, error: null });
});
afterEach(cleanup);

describe("reset-password token lifetime", () => {
  it("shows the form WITHOUT spending the token — even across two loads", async () => {
    land(LINK);
    const first = render(<ResetPasswordPage />);
    await screen.findByPlaceholderText("New password");
    expect(verifyOtp).not.toHaveBeenCalled();
    first.unmount();

    // A scanner/preview/revisit loads it again — still untouched.
    land(LINK);
    render(<ResetPasswordPage />);
    await screen.findByPlaceholderText("New password");
    expect(verifyOtp).not.toHaveBeenCalled();
    expect(setSession).not.toHaveBeenCalled();
    expect(exchangeCodeForSession).not.toHaveBeenCalled();
  });

  it("spends the token exactly once on submit, then sets the password", async () => {
    land(LINK);
    render(<ResetPasswordPage />);
    await screen.findByPlaceholderText("New password");

    fireEvent.change(screen.getByPlaceholderText("New password"), { target: { value: GOOD } });
    fireEvent.change(screen.getByPlaceholderText("Confirm new password"), { target: { value: GOOD } });
    fireEvent.click(screen.getByRole("button", { name: /set new password/i }));

    await waitFor(() => expect(verifyOtp).toHaveBeenCalledTimes(1));
    expect(verifyOtp).toHaveBeenCalledWith({ type: "recovery", token_hash: "TH_ABC" });
    await waitFor(() => expect(updateUser).toHaveBeenCalledWith({ password: GOOD }));
    // Other sessions evicted after the password is set.
    await waitFor(() => expect(signOut).toHaveBeenCalledWith({ scope: "others" }));
  });

  it("does not spend the token when the password is too short", async () => {
    land(LINK);
    render(<ResetPasswordPage />);
    await screen.findByPlaceholderText("New password");

    fireEvent.change(screen.getByPlaceholderText("New password"), { target: { value: "short" } });
    fireEvent.change(screen.getByPlaceholderText("Confirm new password"), { target: { value: "short" } });
    fireEvent.click(screen.getByRole("button", { name: /set new password/i }));

    // The validation error ("Use at least…") is distinct from the always-shown
    // hint ("At least…").
    await screen.findByText(/use at least 12 characters/i);
    expect(verifyOtp).not.toHaveBeenCalled();
    expect(updateUser).not.toHaveBeenCalled();
  });

  it("a used/expired token (verifyOtp errors on submit) shows the request-a-new-link screen", async () => {
    verifyOtp.mockResolvedValue({ data: {}, error: { message: "Token has expired or is invalid" } });
    land(LINK);
    render(<ResetPasswordPage />);
    await screen.findByPlaceholderText("New password");

    fireEvent.change(screen.getByPlaceholderText("New password"), { target: { value: GOOD } });
    fireEvent.change(screen.getByPlaceholderText("Confirm new password"), { target: { value: GOOD } });
    fireEvent.click(screen.getByRole("button", { name: /set new password/i }));

    await screen.findByText(/expired or has already been used/i);
    expect(updateUser).not.toHaveBeenCalled();
    expect(screen.getByText(/request a new link/i)).toBeTruthy();
  });

  it("an error in the URL on load shows the invalid screen without a credential", async () => {
    land("/reset-password#error=access_denied&error_code=otp_expired");
    render(<ResetPasswordPage />);
    await screen.findByText(/expired or has already been used/i);
    expect(verifyOtp).not.toHaveBeenCalled();
  });
});
