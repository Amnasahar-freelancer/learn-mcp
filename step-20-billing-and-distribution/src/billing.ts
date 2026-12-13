// Step 20: plans, usage limits and Stripe (test mode).
//
//   * PLANS: each company is on free, pro or business (company_plans in Neon;
//     no row = free). Each plan has a monthly limit of tool-call units.
//   * METERING (meterTools): at the start of EVERY tool call, the server
//     reads the company's plan and spends the call's units in the company's
//     own Durable Object (org:<orgId>), which handles one request at a time,
//     so twenty parallel calls can't go past the limit. At the limit the call
//     is refused with a clear, recoverable message and an upgrade link that
//     opens outside the chat. get_my_plan and upgrade_plan are never metered,
//     so a company at its limit can still see its plan and upgrade.
//   * HEAVY CALLS (a sales report, a bulk import) cost more units. When one
//     would use 5% or more of the monthly limit, the user confirms first
//     (step 16's sealed confirmation: form-mode elicitation, or the
//     confirmation_token fallback), and the question says how much it uses.
//   * PAYMENT happens on Stripe's own Checkout page, never in the chat:
//     upgrade_plan (admins only) creates the Checkout session ON THE SERVER for
//     the signed-in company and records its ID against that company, then
//     opens it with a URL-mode elicitation (or returns the link). The plan
//     changes only when Stripe's signed webhook says the payment completed.
//   * THE WEBHOOK (/stripe/webhook) checks Stripe's signature. The server
//     tagged the session with the company when it created it; the webhook
//     uses that tag only to pick which company to look in, sets the tenant,
//     and acts only if that company has the session (or subscription) on
//     record. Anything else in the event (metadata, amounts, plan names) is
//     ignored. Each event ID is processed once, and an event older than the
//     last plan change applied is ignored.
import { CLIENT_CAPABILITIES_META_KEY, inputRequired, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { asErrorResult, asTextResult, forTenant, runAsTenant, type Query, type ToolResult } from "./db.js";
import type { Env, TenantContext } from "./env.js";
import { companyStateClient } from "./user-state-client.js";

export const PLANS = ["free", "pro", "business"] as const;
export type Plan = (typeof PLANS)[number];
const PLAN_RANK: Record<Plan, number> = { free: 0, pro: 1, business: 2 };

/** Monthly tool-call units and price. Sized so pro covers a company's Cloudflare and Neon share with margin (see NOTES.md). */
export const PLAN_LIMITS: Record<Plan, number> = { free: 300, pro: 5_000, business: 25_000 };
export const PLAN_PRICES_USD: Record<Plan, number> = { free: 0, pro: 29, business: 99 };

/** Units per call. Everything not listed costs 1. */
export const TOOL_UNITS: Record<string, number> = {
  start_sales_report: 20,
  generate_sales_report: 20,
  bulk_import_orders: 20,
};
/** Never metered: a company at its limit must still be able to see its plan and upgrade. */
export const UNMETERED = new Set(["get_my_plan", "upgrade_plan"]);
/** A call using this share of the monthly limit or more is confirmed first. */
export const CONFIRM_SHARE = 0.05;

export function isPlan(value: unknown): value is Plan {
  return typeof value === "string" && (PLANS as readonly string[]).includes(value);
}

/** The billing month, e.g. "2026-12". Usage resets each calendar month (UTC). */
export function periodKey(date = new Date()): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

export async function readPlan(query: Query, orgId: string): Promise<Plan> {
  const [row] = await query<{ plan: string }>("SELECT plan FROM company_plans WHERE org_id = $1", [orgId]);
  return isPlan(row?.plan) ? row.plan : "free";
}

// ---------------------------------------------------------------------------
// Metering every tool call
// ---------------------------------------------------------------------------

type AnyResult = { isError?: boolean; content?: { type: string; text?: string }[] } & Record<string, unknown>;

/** Minimal surface of step 16's confirmer that metering needs. */
export type BillingConfirmer = {
  check: (ctx: unknown, tool: string, args: Record<string, unknown>, q: { summary: string; word: string }) => Promise<unknown>;
};

/** Is metering on? "enforce" in wrangler.jsonc. Unit tests of earlier steps run without it. */
export function billingEnforced(env: Env): boolean {
  return env.BILLING === "enforce";
}

function upgradeHint(env: Env): string {
  // A ChatGPT directory listing may not promote upgrades (UPGRADE_LINKS=off):
  // the limit still holds, only the upgrade suggestion is dropped.
  return env.UPGRADE_LINKS === "off"
    ? "The limit resets on the 1st of next month (UTC)."
    : "The limit resets on the 1st of next month (UTC). A company admin can raise it now: call upgrade_plan, which opens Stripe's checkout page outside the chat.";
}

export function limitReached(env: Env, tool: string, plan: Plan, used: number, units: number): ToolResult {
  return asErrorResult(
    `This company has used ${used} of the ${PLAN_LIMITS[plan]} units its ${plan} plan allows this month, and ${tool} needs ${units}, so it did not run. Nothing was changed. ${upgradeHint(env)}`,
    { error: "usage_limit_reached", tool, plan, used, limit: PLAN_LIMITS[plan], needed: units, changed: false },
  );
}

/**
 * Wrap every tool registered after this call: read the plan, confirm a heavy
 * call, spend the units, then run. Install it AFTER instrumentTools, so the
 * audit line records a refusal at the limit too.
 */
export function meterTools(server: McpServer, env: Env, auth: TenantContext, confirmer: BillingConfirmer): void {
  if (!billingEnforced(env)) return;
  const original = server.registerTool.bind(server) as (...a: unknown[]) => unknown;
  (server as unknown as { registerTool: (...a: unknown[]) => unknown }).registerTool = (name: unknown, config: unknown, handler: unknown) => {
    const tool = String(name);
    if (UNMETERED.has(tool)) return original(name, config, handler);
    const run = handler as (...a: unknown[]) => Promise<AnyResult>;
    const metered = async (...a: unknown[]) => {
      const units = TOOL_UNITS[tool] ?? 1;
      let plan: Plan;
      try {
        plan = await runAsTenant(env, auth, "read", (query) => readPlan(query, auth.orgId));
      } catch {
        return asErrorResult(`${tool} could not check this company's plan, so it did not run. Try again in a moment.`, { error: "plan_unavailable", tool });
      }
      const limit = PLAN_LIMITS[plan];
      if (units >= limit * CONFIRM_SHARE) {
        const args = (a.length > 1 ? a[0] : {}) as Record<string, unknown>;
        const ctx = a.length > 1 ? a[1] : a[0];
        const pct = Math.round((units / limit) * 100);
        const ask = await confirmer.check(ctx, tool, args, {
          summary: `${tool} uses ${units} of your company's ${limit} monthly units on the ${plan} plan (${pct}% of the month's limit).`,
          word: "YES",
        });
        if (ask) return ask;
      }
      let spent: { ok: boolean; used: number };
      try {
        spent = await companyStateClient(env, auth).consumeUsage(periodKey(), limit, units);
      } catch {
        return asErrorResult(`${tool} could not record this company's usage, so it did not run. Try again in a moment.`, { error: "usage_unavailable", tool });
      }
      if (!spent.ok) return limitReached(env, tool, plan, spent.used, units);
      return run(...a);
    };
    return original(name, config, metered);
  };
}

// ---------------------------------------------------------------------------
// get_my_plan and upgrade_plan
// ---------------------------------------------------------------------------

export async function getMyPlanResult(env: Env, auth: TenantContext): Promise<ToolResult> {
  return forTenant(env, auth, "get_my_plan", "read", async (query) => {
    const plan = await readPlan(query, auth.orgId);
    const period = periodKey();
    let used = 0;
    try {
      used = (await companyStateClient(env, auth).usage(period)).used;
    } catch {
      /* no USER_STATE binding: show 0 used rather than fail */
    }
    const limit = PLAN_LIMITS[plan];
    const showUpgrade = env.UPGRADE_LINKS !== "off" && plan !== "business";
    return asTextResult(
      `Your company is on the ${plan} plan: ${used} of ${limit} units used in ${period} (${Math.max(0, limit - used)} left). ` +
        (showUpgrade ? "A company admin can upgrade with upgrade_plan; payment happens on Stripe's page, outside the chat." : ""),
      { plan, period, used, limit, remaining: Math.max(0, limit - used), priceUsd: PLAN_PRICES_USD[plan], metered: billingEnforced(env), canUpgrade: showUpgrade },
    );
  });
}

export const upgradeInput = z.object({
  plan: z.enum(["pro", "business"]).describe("The plan to move the company to: pro (5,000 units a month, $29) or business (25,000 units, $99)."),
});

/** Stripe's API, behind one object so the tests can replace it. */
export const stripeApi = {
  fetch: (url: string, init: RequestInit) => fetch(url, init),
};

type Checkout = { id: string; url: string };

async function createCheckoutSession(env: Env, orgId: string, plan: "pro" | "business", baseUrl: string): Promise<Checkout> {
  const price = plan === "pro" ? env.STRIPE_PRICE_PRO : env.STRIPE_PRICE_BUSINESS;
  if (!env.STRIPE_SECRET_KEY || !price) throw new Error("stripe_not_configured");
  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": price,
    "line_items[0][quantity]": "1",
    success_url: `${baseUrl}/billing/done`,
    cancel_url: `${baseUrl}/billing/cancelled`,
    // The tag the webhook uses to pick which company to check. Set by the
    // server from the verified token; the webhook still checks the record.
    client_reference_id: orgId,
    "subscription_data[metadata][org_ref]": orgId,
  });
  const res = await stripeApi.fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) throw new Error(`stripe_${res.status}`);
  const session = (await res.json()) as { id?: unknown; url?: unknown };
  if (typeof session.id !== "string" || !/^cs_(test|live)_[A-Za-z0-9]+$/.test(session.id) || typeof session.url !== "string" || !session.url.startsWith("https://checkout.stripe.com/")) {
    throw new Error("stripe_bad_session");
  }
  return { id: session.id, url: session.url };
}

/** Did this request's client declare URL-mode elicitation? */
export function clientSupportsUrlElicitation(ctx: unknown): boolean {
  const envelope = (ctx as { mcpReq?: { envelope?: Record<string, unknown> } } | undefined)?.mcpReq?.envelope;
  const caps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: { url?: unknown } } | undefined;
  return Boolean(caps?.elicitation && "url" in caps.elicitation);
}

export async function upgradePlanResult(env: Env, auth: TenantContext, input: z.infer<typeof upgradeInput>, ctx: ServerContext | undefined): Promise<ToolResult | ReturnType<typeof inputRequired>> {
  if (auth.role !== "admin") {
    return asErrorResult("Only a company admin can change the company's plan. Ask an admin of your company to upgrade.", { error: "forbidden", tool: "upgrade_plan" });
  }
  if (env.UPGRADE_LINKS === "off") {
    return asErrorResult("Upgrades are not offered in this app. A company admin can change the plan from the company's account page.", { error: "upgrades_unavailable" });
  }
  // The elicitation round trip: the user has seen the checkout page. The plan
  // changes only when Stripe's webhook confirms the payment, so don't create
  // a second session; just say what happens next.
  if (ctx?.mcpReq?.inputResponses && Object.keys(ctx.mcpReq.inputResponses).length > 0) {
    return asTextResult(
      `Checkout for the ${input.plan} plan was opened outside the chat. The plan changes only once Stripe confirms the payment; call get_my_plan to check.`,
      { plan: input.plan, changed: false, waitingForPayment: true },
    );
  }
  const current = await runAsTenant(env, auth, "read", (q) => readPlan(q, auth.orgId));
  if (PLAN_RANK[current] >= PLAN_RANK[input.plan]) {
    return asTextResult(`Your company is already on the ${current} plan. Nothing to do.`, { plan: current, changed: false });
  }
  let checkout: Checkout;
  try {
    checkout = await createCheckoutSession(env, auth.orgId, input.plan, env.BETTER_AUTH_URL ?? "");
  } catch (error) {
    const reason = error instanceof Error ? error.message : "stripe_error";
    return asErrorResult(`The checkout page could not be created (${reason}). Nothing was charged and the plan did not change.`, { error: "checkout_unavailable", reason });
  }
  // Recorded against the SIGNED-IN company before anyone pays: the webhook
  // finds the company from this row and nothing else.
  await runAsTenant(env, auth, "write", (q) =>
    q("INSERT INTO checkout_sessions (org_id, session_id, plan, created_by) VALUES ($1, $2, $3, $4)", [auth.orgId, checkout.id, input.plan, auth.userId]),
  );
  const message = `Upgrade to the ${input.plan} plan ($${PLAN_PRICES_USD[input.plan]} a month) on Stripe's secure checkout page. Card details are entered there, never in the chat.`;
  if (clientSupportsUrlElicitation(ctx)) {
    return inputRequired({ inputRequests: { checkout: inputRequired.elicitUrl({ message, url: checkout.url }) } });
  }
  return asTextResult(`${message}\nOpen this link to pay: ${checkout.url}\nThe plan changes once Stripe confirms the payment.`, {
    plan: input.plan,
    checkoutUrl: checkout.url,
    changed: false,
  });
}

// ---------------------------------------------------------------------------
// The Stripe webhook
// ---------------------------------------------------------------------------

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function signStripePayload(secret: string, timestamp: number, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${payload}`)));
}

/** Stripe's Stripe-Signature header (t=...,v1=...), within a 5-minute window. */
export async function verifyStripeSignature(payload: string, header: string, secret: string, nowSeconds = Math.floor(Date.now() / 1000), tolerance = 300): Promise<boolean> {
  const parts = header.split(",").map((p) => p.trim());
  const t = Number(parts.find((p) => p.startsWith("t="))?.slice(2));
  const v1s = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!Number.isFinite(t) || v1s.length === 0 || Math.abs(nowSeconds - t) > tolerance) return false;
  const expected = await signStripePayload(secret, t, payload);
  return v1s.some((v) => constantTimeEqual(v, expected));
}

const stripeEvent = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9]+$/),
  type: z.string().max(100),
  created: z.number().int().positive(),
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});

export type WebhookOutcome = "applied" | "duplicate" | "stale" | "ignored" | "unknown_company";

const ORG_TAG = /^[A-Za-z0-9_-]{1,200}$/;

/** The company's tier, from the tenant registry (D1). Unknown: the shared tier. */
async function tierOf(env: Env, orgId: string): Promise<TenantContext["tier"]> {
  const row = await env.DB.prepare("SELECT tier FROM tenant_registry WHERE org_id = ? LIMIT 1").bind(orgId).first<{ tier?: string }>();
  return row?.tier === "enterprise" ? "enterprise" : "shared";
}

/** Apply one verified event. Exported for the tests. */
export async function applyStripeEvent(env: Env, raw: unknown): Promise<WebhookOutcome> {
  const parsed = stripeEvent.safeParse(raw);
  if (!parsed.success) return "ignored";
  const event = parsed.data;
  const obj = event.data.object;

  let kind: "checkout" | "subscription";
  let tag: unknown;
  if (event.type === "checkout.session.completed") {
    kind = "checkout";
    tag = obj.client_reference_id;
  } else if (event.type === "customer.subscription.deleted" || event.type === "customer.subscription.updated") {
    kind = "subscription";
    tag = (obj.metadata as Record<string, unknown> | undefined)?.org_ref;
  } else {
    return "ignored";
  }
  const ref = obj.id;
  if (typeof ref !== "string" || typeof tag !== "string" || !ORG_TAG.test(tag)) return "unknown_company";

  // The tag only says which company to look in. Under that company's
  // row-level security, the session or subscription must be on record.
  const ctx: TenantContext = { orgId: tag, userId: "service:stripe-webhook", role: "member", tier: await tierOf(env, tag) };
  const known = await runAsTenant(env, ctx, "read", async (q) =>
    kind === "checkout"
      ? (await q("SELECT 1 FROM checkout_sessions WHERE org_id = $1 AND session_id = $2", [ctx.orgId, ref])).length > 0
      : (await q("SELECT 1 FROM company_plans WHERE org_id = $1 AND stripe_subscription_id = $2", [ctx.orgId, ref])).length > 0,
  );
  if (!known) return "unknown_company";
  const eventAt = new Date(event.created * 1000).toISOString();

  return runAsTenant(env, ctx, "write", async (q) => {
    // Compared in SQL, so the database's own timestamps decide what is newer.
    const current = (await q<{ plan: string; newer: boolean | null }>("SELECT plan, plan_event_at > $2::timestamptz AS newer FROM company_plans WHERE org_id = $1 FOR UPDATE", [ctx.orgId, eventAt]))[0];
    const stale = current?.newer === true;

    let next: { plan: Plan; subscription?: string; customer?: string } | null = null;
    if (!stale && kind === "checkout") {
      const [session] = await q<{ plan: string }>("SELECT plan FROM checkout_sessions WHERE org_id = $1 AND session_id = $2", [ctx.orgId, ref]);
      if (session && isPlan(session.plan) && obj.payment_status !== "unpaid") {
        next = {
          plan: session.plan,
          subscription: typeof obj.subscription === "string" ? obj.subscription : undefined,
          customer: typeof obj.customer === "string" ? obj.customer : undefined,
        };
        await q("UPDATE checkout_sessions SET completed_at = now() WHERE org_id = $1 AND session_id = $2", [ctx.orgId, ref]);
      }
    } else if (!stale && kind === "subscription") {
      const ended = event.type === "customer.subscription.deleted" || ["canceled", "unpaid", "incomplete_expired"].includes(String(obj.status));
      if (ended) next = { plan: "free" };
    }

    const outcome = stale ? "stale" : next ? "applied" : "ignored";
    const inserted = await q("INSERT INTO stripe_events (org_id, event_id, type, event_created, outcome) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (event_id) DO NOTHING RETURNING event_id", [
      ctx.orgId,
      event.id,
      event.type,
      eventAt,
      outcome,
    ]);
    if (inserted.length === 0) return "duplicate";
    if (!next) return outcome;

    const down = current && isPlan(current.plan) && PLAN_RANK[next.plan] < PLAN_RANK[current.plan];
    await q(
      `INSERT INTO company_plans (org_id, plan, stripe_customer_id, stripe_subscription_id, plan_event_at, downgraded_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, CASE WHEN $6 THEN now() END, now())
       ON CONFLICT (org_id) DO UPDATE SET
         plan = EXCLUDED.plan,
         stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, company_plans.stripe_customer_id),
         stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, company_plans.stripe_subscription_id),
         plan_event_at = EXCLUDED.plan_event_at,
         downgraded_at = CASE WHEN $6 THEN now() ELSE company_plans.downgraded_at END,
         updated_at = now()`,
      [ctx.orgId, next.plan, next.customer ?? null, next.subscription ?? null, eventAt, Boolean(down)],
    );
    return "applied";
  });
}

/** POST /stripe/webhook: no sign-in; Stripe's signature is the only proof. */
export async function handleStripeWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!env.STRIPE_WEBHOOK_SECRET) return new Response("Webhook not configured", { status: 503 });
  const payload = await request.text();
  if (payload.length > 256_000) return new Response("Too large", { status: 413 });
  const ok = await verifyStripeSignature(payload, request.headers.get("stripe-signature") ?? "", env.STRIPE_WEBHOOK_SECRET);
  if (!ok) return new Response("Bad signature", { status: 400 });
  let body: unknown;
  try {
    body = JSON.parse(payload);
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  const outcome = await applyStripeEvent(env, body);
  // 200 for every verified event, so Stripe doesn't retry one we chose to ignore.
  return Response.json({ received: true, outcome });
}

// ---------------------------------------------------------------------------
// Run-time check for queued work (imports, reports)
// ---------------------------------------------------------------------------

/** True when the company's plan went down after this work was started: stop it. */
export async function planCancelledSince(query: Query, orgId: string, startedAt: string | Date): Promise<boolean> {
  const [row] = await query<{ cancelled: boolean | null }>("SELECT downgraded_at > $2::timestamptz AS cancelled FROM company_plans WHERE org_id = $1", [
    orgId,
    new Date(startedAt).toISOString(),
  ]);
  return row?.cancelled === true;
}

export const PLAN_CANCELLED = "The company's paid plan was cancelled after this work started, so the rest of it was not done.";
