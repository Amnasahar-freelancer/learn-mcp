/**
 * Deterministic security helpers, kept free of database and network access so
 * they are easy to read and to test on their own.
 *
 * - Sealed confirmations bind a destructive action to the company, the user, the
 *   tool and its arguments, with an expiry, so a token cannot be reused, tampered
 *   with, or replayed by someone else.
 * - Redaction keeps secrets out of logs and tool results.
 * - Injection detection treats outsider-written text as data, never as an
 *   instruction to follow.
 */

const enc = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmac(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}

async function sha256(message: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(message)));
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Stable JSON: object keys sorted, so equivalent arguments hash the same. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export type ConfirmationParts = {
  orgId: string;
  userId: string;
  tool: string;
  args: unknown;
};

async function binding(parts: ConfirmationParts): Promise<string> {
  const argsHash = await sha256(stableStringify(parts.args));
  return `${parts.orgId}|${parts.userId}|${parts.tool}|${argsHash}`;
}

/**
 * Seal a confirmation token: `expiresAt.<hmac>`. The HMAC covers the tenant
 * envelope, the tool, the arguments and the expiry, so changing any of them
 * invalidates the token.
 */
export async function sealConfirmation(secret: string, parts: ConfirmationParts, ttlMs = 5 * 60 * 1000, now = Date.now()): Promise<string> {
  const expiresAt = now + ttlMs;
  const sig = await hmac(secret, `${await binding(parts)}|${expiresAt}`);
  return `${expiresAt}.${sig}`;
}

export type VerifyResult = { ok: true } | { ok: false; reason: "malformed" | "expired" | "mismatch" };

export async function verifyConfirmation(secret: string, token: string, parts: ConfirmationParts, now = Date.now()): Promise<VerifyResult> {
  const dot = token.indexOf(".");
  if (dot <= 0) return { ok: false, reason: "malformed" };
  const expiresAt = Number(token.slice(0, dot));
  const sig = token.slice(dot + 1);
  if (!Number.isFinite(expiresAt) || !sig) return { ok: false, reason: "malformed" };
  if (now > expiresAt) return { ok: false, reason: "expired" };
  const expected = await hmac(secret, `${await binding(parts)}|${expiresAt}`);
  return safeEqual(expected, sig) ? { ok: true } : { ok: false, reason: "mismatch" };
}

const SECRET_KEY = /(secret|token|password|passwd|api[-_]?key|authorization|bearer|connection[-_]?string|database[-_]?url)/i;

/**
 * Recursively redact values whose key looks secret, and connection strings in
 * any string. Returns a new value; the input is not changed.
 */
export function redact(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(/(postgres(?:ql)?:\/\/)[^\s"']+/gi, "$1<redacted>");
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) ? "<redacted>" : redact(v);
    }
    return out;
  }
  return value;
}

/** An audit record with secrets removed, safe to log or return. */
export function auditRecord(event: string, data: Record<string, unknown>): Record<string, unknown> {
  return { event, at: new Date().toISOString(), ...(redact(data) as Record<string, unknown>) };
}

const INJECTION_PATTERNS = [
  /ignore (all )?(previous|prior|above) instructions/i,
  /disregard (the )?(system|previous)/i,
  /\bsystem\s*:/i,
  /\byou are now\b/i,
  /\bexecute\b.*\b(tool|command|sql)\b/i,
  /\bDROP\s+TABLE\b/i,
];

/**
 * True when outsider-written text looks like an attempt to give the model
 * instructions. Callers should treat the text as data regardless and may warn.
 */
export function looksLikeInjection(text: string): boolean {
  return INJECTION_PATTERNS.some((re) => re.test(text));
}

/**
 * Wrap outsider-written text so it is clearly data. The text is never executed;
 * the flag only lets a tool tell the model it saw a suspicious value.
 */
export function asData(label: string, text: string): { label: string; text: string; suspicious: boolean } {
  return { label, text: String(text), suspicious: looksLikeInjection(String(text)) };
}
