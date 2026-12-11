"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { createBrowserClient } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
import { MIN_PASSWORD_LENGTH, validateNewPassword } from "@/lib/auth/password-rules";

type Stage = "checking" | "ready" | "invalid";

/**
 * The page a recovery link lands on.
 *
 * Supabase minted the token (admin generateLink, type recovery) and we emailed
 * the link from hello@. The link is single-use and expires in an hour; when it
 * is expired or already spent, Supabase redirects here with an `error` in the
 * URL and we must say so plainly — never a blank page.
 *
 * The browser client is built lazily (never in render) for the same reason the
 * login form builds its client in the submit handler: this page is prerendered,
 * and constructing the client at build time would couple the build to a runtime
 * secret. detectSessionInUrl is OFF so WE decide how the URL is read, rather
 * than racing the library for the one-time token.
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
  const ran = useRef(false);

  function client(): SupabaseClient {
    if (!clientRef.current) clientRef.current = makeClient();
    return clientRef.current;
  }

  // Establish the recovery session from whatever the link carried.
  useEffect(() => {
    // Guard dev StrictMode's double-invoke: consuming a one-time token twice
    // would turn a valid link into an "invalid" screen on the second pass.
    if (ran.current) return;
    ran.current = true;

    (async () => {
      const qp = new URLSearchParams(window.location.search);
      const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));

      // Expired or already-used links arrive with an error, in the hash (the
      // implicit redirect) or the query. This is the case the user is told to
      // "request a new one" for.
      if (
        hash.get("error") ||
        hash.get("error_code") ||
        qp.get("error") ||
        qp.get("error_code")
      ) {
        setStage("invalid");
        return;
      }

      const clearUrl = () =>
        window.history.replaceState(null, "", window.location.pathname);

      try {
        const tokenHash = qp.get("token_hash");
        if (tokenHash) {
          const { error: e } = await client().auth.verifyOtp({
            type: "recovery",
            token_hash: tokenHash,
          });
          clearUrl();
          setStage(e ? "invalid" : "ready");
          return;
        }

        const code = qp.get("code");
        if (code) {
          const { error: e } = await client().auth.exchangeCodeForSession(code);
          clearUrl();
          setStage(e ? "invalid" : "ready");
          return;
        }

        const accessToken = hash.get("access_token");
        const refreshToken = hash.get("refresh_token");
        if (accessToken && refreshToken) {
          const { error: e } = await client().auth.setSession({
            access_token: accessToken,
            refresh_token: refreshToken,
          });
          clearUrl();
          setStage(e ? "invalid" : "ready");
          return;
        }

        // No credentials in the URL — but the library may already hold a
        // recovery session from a prior step. Only then is the form safe.
        const { data } = await client().auth.getSession();
        setStage(data.session ? "ready" : "invalid");
      } catch {
        setStage("invalid");
      }
    })();
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const problem = validateNewPassword(password, confirm);
    if (problem) {
      setError(problem);
      return;
    }
    setPending(true);
    setError(null);

    const { error: upErr } = await client().auth.updateUser({ password });
    if (upErr) {
      setPending(false);
      // The recovery session can lapse between landing and submitting; if it
      // has, send them back to ask for a fresh link rather than leaving them
      // stuck on an error they can't clear.
      const msg = upErr.message.toLowerCase();
      if (msg.includes("session") || msg.includes("expired") || msg.includes("jwt")) {
        setStage("invalid");
        return;
      }
      setError(upErr.message);
      return;
    }

    // New password set. Sign out this user's OTHER sessions (a reset should
    // evict anywhere an old password might still be logged in) but keep this
    // one — they're signed in now — and land on Open with a full navigation so
    // the server layout re-reads the fresh cookie.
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
