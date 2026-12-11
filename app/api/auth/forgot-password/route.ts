import { NextResponse, after } from "next/server";
import { createRateLimiter } from "@/lib/rate-limit";
import {
  FORGOT_PASSWORD_LIMITS,
  forgotPasswordAllowed,
  processForgotPassword,
} from "@/lib/auth/password-reset";

// ------------------------------------------------------------
// Public "Forgot password?" endpoint.  { email }
//
// It ALWAYS answers the same thing, whether or not the address belongs to a
// team member — revealing which emails have accounts would turn this into an
// account-enumeration oracle. The actual lookup-and-send happens in after(),
// so the response time is the same for a real account and a stranger (an
// existing account does real work — mint a link, send mail — and a timing
// difference would leak exactly what the neutral message hides).
// ------------------------------------------------------------

const NEUTRAL = "If that email belongs to a team member, a reset link is on its way.";

// Module-scoped so the counts persist across requests to one instance. See the
// honest note in lib/rate-limit.ts about per-instance scope.
const emailLimiter = createRateLimiter(
  FORGOT_PASSWORD_LIMITS.perEmail.limit,
  FORGOT_PASSWORD_LIMITS.perEmail.windowMs
);
const ipLimiter = createRateLimiter(
  FORGOT_PASSWORD_LIMITS.perIp.limit,
  FORGOT_PASSWORD_LIMITS.perIp.windowMs
);

export async function POST(request: Request) {
  let payload: Record<string, unknown>;
  try {
    payload = ((await request.json()) ?? {}) as Record<string, unknown>;
  } catch {
    // Even a malformed body gets the neutral answer — nothing to learn here.
    return NextResponse.json({ message: NEUTRAL });
  }

  const email =
    typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0] ?? "unknown";

  // Over the limit → still the neutral message (a 429 would itself leak that
  // this address keeps being tried), we simply don't send.
  if (email && forgotPasswordAllowed(emailLimiter, ipLimiter, email, ip)) {
    after(async () => {
      // Result is deliberately discarded: the client must never learn whether
      // an account existed or whether the send succeeded.
      await processForgotPassword(email);
    });
  }

  return NextResponse.json({ message: NEUTRAL });
}
