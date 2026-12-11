"use client";

import { useState } from "react";
import Link from "next/link";

const NEUTRAL = "If that email belongs to a team member, a reset link is on its way.";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [pending, setPending] = useState(false);
  // Once submitted, we show the same neutral confirmation no matter what — the
  // page must never reveal whether an account exists.
  const [sent, setSent] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    try {
      await fetch("/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
      });
    } catch {
      // A network error must not become a "that account doesn't exist" signal.
      // We still land on the neutral confirmation; the worst case is the person
      // tries again.
    }
    setPending(false);
    setSent(true);
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-gray-950 px-4">
      <div className="w-full max-w-sm rounded-2xl bg-white p-8 shadow-xl">
        <div className="mb-6 text-center">
          <div className="text-xs font-semibold uppercase tracking-widest text-brand-600">
            Blanks Sports Nutrition
          </div>
          <h1 className="mt-1 text-2xl font-bold">Reset your password</h1>
        </div>

        {sent ? (
          <>
            <p className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-center text-sm text-emerald-800">
              {NEUTRAL}
            </p>
            <p className="mt-4 text-center text-xs text-gray-500">
              The link works once and expires in an hour. Check your spam folder if
              it doesn&apos;t arrive shortly.
            </p>
          </>
        ) : (
          <>
            <p className="mb-4 text-center text-sm text-gray-600">
              Enter your work email and we&apos;ll send you a link to set a new
              password.
            </p>
            <form onSubmit={submit} className="space-y-3">
              <input
                type="email"
                required
                autoComplete="email"
                autoFocus
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@blankssportsnutrition.com"
                className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm focus:border-brand-400 focus:outline-none"
              />
              <button
                type="submit"
                disabled={pending}
                className="w-full rounded-lg bg-gray-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-gray-700 disabled:opacity-50"
              >
                {pending ? "Sending…" : "Send reset link"}
              </button>
            </form>
          </>
        )}

        <p className="mt-6 text-center text-xs text-gray-400">
          <Link href="/login" className="hover:text-gray-600">
            Back to sign in
          </Link>
        </p>
      </div>
    </div>
  );
}
