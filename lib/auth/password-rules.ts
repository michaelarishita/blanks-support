/**
 * Pure password rules, in their OWN module with zero server imports, so the
 * client reset-password form can import them without dragging the service-role
 * admin client (and the rest of the reset send path) into the browser bundle.
 * The server re-checks with the exact same function.
 */

/** The floor the UI enforces and the server re-checks. */
export const MIN_PASSWORD_LENGTH = 12;

/** Returns an error string, or null when the pair is acceptable. */
export function validateNewPassword(
  password: string,
  confirm: string
): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (password !== confirm) return "Those two passwords don't match.";
  return null;
}
