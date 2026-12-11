"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { createBrowserClient } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
import { MIN_PASSWORD_LENGTH, validateNewPassword } from "@/lib/auth/password-rules";

type Stage = "checking" | "ready" | "invalid";

// What the link carried, held in memory until the user submits. The whole point
// of this page's design: the one-time token is NOT spent here, only stashed.
type Credential =
  | { kind: "token_hash"; tokenHash: string }
  | { kind: "code"; code: string }
  | { kind: "tokens"; accessToken: string; refreshToken: string };

/**
 * The page a recovery link lands on.
 *
 * Supabase minted the token (admin generateLink, type recovery) and we emailed
 * the link from hello@. The link is single-use and expires in an hour.
 *
 * CONSUMED ON SUBMIT, NEVER ON LOAD. Email security appliances and link
 * previewers fetch URLs — and some execute the page's JavaScript — before a
 * human ever clicks. If this page verified the token on load, a scanner would
 * burn it and the real person would arrive to an "already used" message. So on
 * load we only READ the credential out of the URL and show the form; the token
 * is spent exactly once, when the new password is submitted. Loading the page
 * any number of times changes nothing.
 *
 * When the link is expired or already used, Supabase can redirect here with an
 * `error` in the URL (the implicit path); that we can tell on load. An expired
 * token_hash only reveals itself when we try to use it on submit — either way
 * the person gets a clear message and a way to request a fresh link, never a
 * blank page.
 *
 * The browser client is built lazily (never in render) for the same reason the
 * login form builds its client in the submit handler: this page is prerendered,
 * and constructing the client at build time would couple the build to a runtime
 * secret. detectSessionInUrl is OFF so the library never consumes the token
 * behind our back on load.
 */
function makeClient(): SupabaseClient {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { auth: { detectSessionInUrl: false } }
  );
}

export default function ResetPasswordPage() {
  const [stage, setStage] = useState<Stage>("checking");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clientRef = useRef<SupabaseClient | null>(null);
  const credentialRef = useRef<Credential | null>(null);
  const ran = useRef(false);

  function client(): SupabaseClient {
    if (!clientRef.current) clientRef.current = makeClient();
    return clientRef.current;
  }

  // Read — do NOT verify — whatever the link carried.
  useEffect(() => {
    if (ran.current) return;
    ran.current = true;

    const qp = new URLSearchParams(window.location.search);
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));

    // Expired/used links can arrive already turned into an error (implicit path).
    if (
      hash.get("error") ||
      hash.get("error_code") ||
      qp.get("error") ||
      qp.get("error_code")
    ) {
      setStage("invalid");
      return;
    }

    let credential: Credential | null = null;
    const tokenHash = qp.get("token_hash");
    const code = qp.get("code");
    const accessToken = hash.get("access_token");
    const refreshToken = hash.get("refresh_token");

    if (tokenHash) credential = { kind: "token_hash", tokenHash };
    else if (code) credential = { kind: "code", code };
    else if (accessToken && refreshToken)
      credential = { kind: "tokens", accessToken, refreshToken };

    credentialRef.current = credential;

    // Strip the credential from the address bar now that we hold it — out of
    // the browser history and off the screen. We have NOT spent it.
    if (credential) {
      window.history.replaceState(null, "", window.location.pathname);
      setStage("ready");
    } else {
      setStage("invalid");
    }
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    // Validate BEFORE touching the token: a mistyped password must not burn it.
    const problem = validateNewPassword(password, confirm);
    if (problem) {
      setError(problem);
      return;
    }
    const cred = credentialRef.current;
    if (!cred) {
      setStage("invalid");
      return;
    }

    setPending(true);
    setError(null);

    // 1) Spend the one-time credential to establish the recovery session. This
    //    is the ONLY place it happens.
    let sessionError: { message: string } | null = null;
    if (cred.kind === "token_hash") {
      const { error: e1 } = await client().auth.verifyOtp({
        type: "recovery",
        token_hash: cred.tokenHash,
      });
      sessionError = e1;
    } else if (cred.kind === "code") {
      const { error: e2 } = await client().auth.exchangeCodeForSession(cred.code);
      sessionError = e2;
    } else {
      const { error: e3 } = await client().auth.setSession({
        access_token: cred.accessToken,
        refresh_token: cred.refreshToken,
      });
      sessionError = e3;
    }
    if (sessionError) {
      // Expired or already used — only knowable now, on use.
      setPending(false);
      setStage("invalid");
      return;
    }

    // 2) Set the new password.
    const { error: upErr } = await client().auth.updateUser({ password });
    if (upErr) {
      setPending(false);
      const msg = upErr.message.toLowerCase();
      if (msg.includes("session") || msg.includes("expired") || msg.includes("jwt")) {
        setStage("invalid");
        return;
      }
      setError(upErr.message);
      return;
    }

    // 3) Evict this user's OTHER sessions (a reset should log out anywhere an
    //    old password might still be signed in) but keep this one, then land on
    //    Open with a full navigation so the server re-reads the fresh cookie.
    try {
      await client().auth.signOut({ scope: "others" });
    } catch {
      // Best effort: failing to evict other sessions must not block the person
      // who just proved they hold the inbox.
    }
    window.location.assign("/inbox?view=open");
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-gray-950 px-4">
      <div className="w-full max-w-sm rounded-2xl bg-white p-8 shadow-xl">
        <div className="mb-6 text-center">
          <div className="text-xs font-semibold uppercase tracking-widest text-brand-600">
            Blanks Sports Nutrition
          </div>
          <h1 className="mt-1 text-2xl font-bold">Choose a new password</h1>
        </div>

        {stage === "checking" && (
          <p className="text-center text-sm text-gray-500">Checking your link…</p>
        )}

        {stage === "invalid" && (
          <>
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-center text-sm text-amber-800">
              This reset link has expired or has already been used. Reset links
              work once and last an hour.
            </p>
            <Link
              href="/forgot-password"
              className="mt-4 block w-full rounded-lg bg-gray-900 px-4 py-2.5 text-center text-sm font-semibold text-white hover:bg-gray-700"
            >
              Request a new link
            </Link>
          </>
        )}

        {stage === "ready" && (
          <form onSubmit={submit} className="space-y-3">
            <div className="relative">
              <input
                type={show ? "text" : "password"}
                required
                autoComplete="new-password"
                autoFocus
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="New password"
                className="w-full rounded-lg border border-gray-300 px-3 py-2.5 pr-14 text-sm focus:border-brand-400 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShow((s) => !s)}
                className="absolute inset-y-0 right-0 px-3 text-xs font-semibold text-gray-500 hover:text-gray-700"
                aria-label={show ? "Hide password" : "Show password"}
              >
                {show ? "Hide" : "Show"}
              </button>
            </div>
            <input
              type={show ? "text" : "password"}
              required
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              placeholder="Confirm new password"
              className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm focus:border-brand-400 focus:outline-none"
            />
            <p className="text-xs text-gray-400">
              At least {MIN_PASSWORD_LENGTH} characters.
            </p>
            <button
              type="submit"
              disabled={pending}
              className="w-full rounded-lg bg-gray-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-gray-700 disabled:opacity-50"
            >
              {pending ? "Saving…" : "Set new password"}
            </button>
            {error && <p className="text-center text-sm text-red-600">{error}</p>}
          </form>
        )}
      </div>
    </div>
  );
}
