// Step 16: destructive tools confirm before they act (src/security.ts). Tests
// that are about what such a tool DOES, not about the confirmation itself,
// use the two-call fallback through this helper. test/security.test.ts covers
// the confirmation (elicitation, refusals) on its own.

/** A test-only HMAC key (the codec needs at least 32 bytes). Never a real secret. */
export const TEST_CONFIRMATION_KEY = "test-only-confirmation-key-0123456789abcdef";

/** Call a destructive tool, and if it asks to confirm, confirm with the token it returned (as a user saying yes would). */
export async function confirmed<R extends { structuredContent?: Record<string, unknown> }>(call: (args: Record<string, unknown>) => Promise<R>, args: Record<string, unknown> = {}): Promise<R> {
  const first = await call(args);
  const token = first?.structuredContent?.confirmation_token;
  if (first?.structuredContent?.confirmationRequired === true && typeof token === "string") return call({ ...args, confirmation_token: token });
  return first;
}

/** The text of a result without the untrusted-data notice in front of it. */
export function withoutNotice(text: string): string {
  return text.replace(/^\[The result below contains text from your company's records[^\]]*\]\n/, "");
}
