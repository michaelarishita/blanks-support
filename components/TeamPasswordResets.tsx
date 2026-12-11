"use client";

import { useState, useTransition } from "react";
import { sendAgentPasswordReset } from "@/app/(dashboard)/settings/actions";

export interface TeamMember {
  id: string;
  name: string | null;
  display_name: string | null;
  email: string;
  role: string;
  is_active: boolean;
}

function Row({ member }: { member: TeamMember }) {
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const label = member.display_name || member.name || member.email;

  function send() {
    if (
      !confirm(
        `Email a password-reset link to ${label}? It goes to their inbox, works once, and expires in an hour. You won't see or set their password.`
      )
    )
      return;
    setResult(null);
    startTransition(async () => {
      const res = await sendAgentPasswordReset(member.id);
      if (res.error) {
        setResult({ ok: false, message: res.error });
      } else {
        setResult({ ok: true, message: `Reset link emailed to ${label}.` });
      }
    });
  }

  return (
    <li className="flex items-center justify-between gap-4 py-3">
      <div className="min-w-0">
        <div className="flex items-center gap-2 text-sm">
          <span className="truncate font-medium text-gray-800">{label}</span>
          {member.role === "admin" && (
            <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-gray-500">
              admin
            </span>
          )}
          {!member.is_active && (
            <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-gray-400">
              inactive
            </span>
          )}
        </div>
        <div className="truncate text-xs text-gray-500">{member.email}</div>
        {result && (
          <div
            className={`mt-1 text-xs ${result.ok ? "text-emerald-600" : "text-red-600"}`}
          >
            {result.message}
          </div>
        )}
      </div>
      <button
        onClick={send}
        disabled={pending || !member.is_active}
        className="shrink-0 rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
      >
        {pending ? "Sending…" : "Send password reset"}
      </button>
    </li>
  );
}

export default function TeamPasswordResets({ members }: { members: TeamMember[] }) {
  if (members.length === 0) {
    return <p className="text-sm text-gray-500">No teammates to show.</p>;
  }
  return (
    <ul className="divide-y divide-gray-100">
      {members.map((m) => (
        <Row key={m.id} member={m} />
      ))}
    </ul>
  );
}
