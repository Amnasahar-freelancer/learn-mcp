// Step 16: nothing secret in logs. Error messages from drivers and libraries
// can carry a connection string (with its password), a token or a key. Every
// place the server logs an error goes through safeError, which removes them.

const PATTERNS: [RegExp, string][] = [
  // postgres://user:password@host/db and friends: keep the scheme only.
  [/\b(postgres(?:ql)?|mysql|redis|rediss|amqps?):\/\/[^\s'"<>]+/gi, "$1://[redacted]"],
  // Authorization headers and bare bearer tokens.
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]"],
  // JWTs (header.payload.signature).
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, "[redacted-jwt]"],
  // Stripe-style and webhook keys: sk_test_..., whsec_...
  [/\b(sk|pk|rk|whsec)_[A-Za-z0-9_]{8,}/g, "[redacted-key]"],
  // password=... / secret=... in query strings or messages.
  [/\b(password|passwd|pwd|secret|token|api[_-]?key)=([^\s&'"]+)/gi, "$1=[redacted]"],
];

export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** An error's message, safe to log: secrets removed, and short. */
export function safeError(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error)).slice(0, 300);
}
