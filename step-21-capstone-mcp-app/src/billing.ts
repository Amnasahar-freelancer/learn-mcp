export type Plan = "free" | "pro" | "business";

export const PLANS: Plan[] = ["free", "pro", "business"];

/** Monthly tool-call limits per plan, counted per company. */
export const PLAN_LIMITS: Record<Plan, number> = {
  free: 100,
  pro: 1_000,
  business: 10_000,
};

export const PLAN_PRICES_USD: Record<Plan, number> = {
  free: 0,
  pro: 29,
  business: 99,
};

export function isKnownPlan(value: unknown): value is Plan {
  return value === "free" || value === "pro" || value === "business";
}

export function checkUsageLimit(plan: Plan, used: number): { allowed: boolean; limit: number; remaining: number } {
  const limit = PLAN_LIMITS[plan];
  const remaining = Math.max(0, limit - Math.max(0, used));
  return { allowed: used < limit, limit, remaining };
}

/** The billing period key, e.g. "2026-12". Limits reset each month. */
export function periodKey(date = new Date()): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return toHex(sig);
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Verify a Stripe webhook signature (`t=...,v1=...`). Rejects an old timestamp
 * (replay window) and any payload whose HMAC does not match.
 */
export async function verifyStripeSignature(
  payload: string,
  header: string,
  secret: string,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  const parts = header.split(",").map((p) => p.trim());
  const tsPart = parts.find((p) => p.startsWith("t="));
  const v1s = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!tsPart || v1s.length === 0) return false;
  const timestamp = Number(tsPart.slice(2));
  if (!Number.isFinite(timestamp)) return false;
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;
  const expected = await hmacSha256Hex(secret, `${timestamp}.${payload}`);
  return v1s.some((v1) => constantTimeEqual(v1, expected));
}

type Queryable = { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> };

/**
 * Apply a Stripe event idempotently. A duplicate event id is ignored; a
 * checkout completion moves the company to the paid plan using the metadata the
 * Checkout session carried (`org_id`, `plan`).
 */
export async function handleStripeEvent(client: Queryable, event: any): Promise<{ duplicate: boolean; applied: boolean }> {
  if (!event || typeof event.id !== "string") return { duplicate: false, applied: false };
  const ins = await client.query("INSERT INTO stripe_events (id, type) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING id", [event.id, event.type]);
  if (ins.rows.length === 0) return { duplicate: true, applied: false };

  if (event.type === "checkout.session.completed") {
    const object = event.data?.object ?? {};
    const orgId = object.metadata?.org_id;
    const plan = object.metadata?.plan;
    if (typeof orgId === "string" && isKnownPlan(plan)) {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      await client.query(
        "INSERT INTO org_plans (org_id, plan, stripe_customer_id) VALUES ($1, $2, $3) ON CONFLICT (org_id) DO UPDATE SET plan = $2, stripe_customer_id = $3, updated_at = now()",
        [orgId, plan, object.customer ?? null],
      );
      return { duplicate: false, applied: true };
    }
  }
  return { duplicate: false, applied: false };
}

/**
 * Consume `amount` of the company's monthly quota in one atomic statement. The
 * WHERE clause makes concurrent calls race safely: only the rows that still fit
 * under the limit are updated, so two callers cannot both pass the last slot.
 */
export async function consumeUsage(client: Queryable, orgId: string, limit: number, amount = 1, period = periodKey()): Promise<{ ok: boolean; used: number }> {
  const res = await client.query(
    `INSERT INTO org_usage (org_id, period, used) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, period) DO UPDATE SET used = org_usage.used + $3
     WHERE org_usage.used + $3 <= $4
     RETURNING used`,
    [orgId, period, amount, limit],
  );
  if (res.rows.length === 0) return { ok: false, used: limit };
  return { ok: true, used: Number((res.rows[0] as { used: unknown }).used) };
}
