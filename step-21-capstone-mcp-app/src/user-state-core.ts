/**
 * Pure logic for the UserState Durable Object (step 11).
 *
 * Kept free of any runtime import so it can be unit-tested in plain Node.
 * The Durable Object (src/user-state.ts) is a thin storage wrapper around
 * these functions; because one object handles a key's requests in turn, the
 * read/modify/write in the object is serialized and the counts are exact.
 */

/** One draft line: a product of the company's catalog (by SKU) and how many. */
export type DraftItem = { sku: string; quantity: number };

export type Draft = {
  /** Unique per draft; stored with the order it becomes, so a retried submit can't create a second order. */
  draftId: string;
  /** An existing customer of the company, by email (as create_order takes it). */
  customer_email: string | null;
  items: DraftItem[];
  createdAt: number;
  updatedAt: number;
  /** Set while submit_draft is writing the order; other changes wait until it ends. */
  submitting: { startedAt: number } | null;
};

export type RateState = { windowStart: number; count: number };

export type RateDecision = {
  allowed: boolean;
  state: RateState;
  remaining: number;
  retryAfterMs: number;
};

/** At most 20 write-tool calls per user per minute. */
export const RATE_LIMIT = 20;
export const RATE_WINDOW_MS = 60_000;

/** A draft left untouched for a day is stale and is cleared. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/** The same limits create_order enforces: 1 to 1,000 of a product, at most 20 products. */
export const MAX_ITEM_QUANTITY = 1000;
export const MAX_DRAFT_LINES = 20;

/** How long a submit may hold the draft before another submit may try again. */
export const SUBMIT_LOCK_MS = 60_000;

export function emptyDraft(now: number, draftId: string): Draft {
  return { draftId, customer_email: null, items: [], createdAt: now, updatedAt: now, submitting: null };
}

export type AddResult =
  | { ok: true; draft: Draft }
  | { ok: false; error: "too_many_lines" | "quantity_too_large"; draft: Draft };

/**
 * Add a product to a draft (summing the quantity if the SKU is already
 * there) and, if given, set the customer. Never changes the input draft.
 * Refuses instead of silently capping, so the user always gets what they see.
 */
export function addToDraft(draft: Draft, item: DraftItem, customerEmail: string | undefined, now: number): AddResult {
  const items = draft.items.map((i) => ({ ...i }));
  const existing = items.find((i) => i.sku === item.sku);
  if (existing) {
    if (existing.quantity + item.quantity > MAX_ITEM_QUANTITY) return { ok: false, error: "quantity_too_large", draft };
    existing.quantity += item.quantity;
  } else {
    if (items.length >= MAX_DRAFT_LINES) return { ok: false, error: "too_many_lines", draft };
    if (item.quantity > MAX_ITEM_QUANTITY) return { ok: false, error: "quantity_too_large", draft };
    items.push({ sku: item.sku, quantity: item.quantity });
  }
  return {
    ok: true,
    draft: { ...draft, items, customer_email: customerEmail ?? draft.customer_email, updatedAt: now },
  };
}

/** Stale once a full day has passed since the last change (the alarm fires at exactly that time). */
export function isDraftStale(draft: Pick<Draft, "updatedAt"> | undefined | null, now: number): boolean {
  return !!draft && now - draft.updatedAt >= DRAFT_TTL_MS;
}

/** True while a submit holds the draft (and has not run past its lock). */
export function isSubmitLocked(draft: Draft | null | undefined, now: number): boolean {
  return !!draft?.submitting && now - draft.submitting.startedAt < SUBMIT_LOCK_MS;
}

/** A draft can be submitted only with a customer and at least one item. */
export function draftIsSubmittable(draft: Draft | null): draft is Draft & { customer_email: string } {
  return !!draft && !!draft.customer_email && draft.items.length > 0;
}

/**
 * Read whatever is stored under the draft key and return a current Draft.
 * Drafts saved by the first Step 11 build used product_id and customer_id;
 * they are upgraded (product_id becomes sku; the old customer ID can't be
 * turned into an email, so the customer must be set again). Anything that
 * isn't a draft gives null.
 */
export function normalizeDraft(raw: unknown, now: number, newId: () => string): { draft: Draft | null; upgraded: boolean } {
  if (!raw || typeof raw !== "object") return { draft: null, upgraded: false };
  const r = raw as Record<string, unknown>;
  const rawItems = Array.isArray(r.items) ? r.items : [];
  const items: DraftItem[] = [];
  let upgraded = false;
  for (const it of rawItems) {
    if (!it || typeof it !== "object") continue;
    const o = it as Record<string, unknown>;
    const sku = typeof o.sku === "string" ? o.sku : typeof o.product_id === "string" ? ((upgraded = true), o.product_id) : null;
    const quantity = typeof o.quantity === "number" && Number.isInteger(o.quantity) ? o.quantity : null;
    if (sku && quantity && quantity > 0) items.push({ sku, quantity: Math.min(quantity, MAX_ITEM_QUANTITY) });
  }
  if (typeof r.draftId !== "string") upgraded = true;
  const updatedAt = typeof r.updatedAt === "number" ? r.updatedAt : now;
  const draft: Draft = {
    draftId: typeof r.draftId === "string" ? r.draftId : newId(),
    customer_email: typeof r.customer_email === "string" ? r.customer_email : null,
    items: items.slice(0, MAX_DRAFT_LINES),
    createdAt: typeof r.createdAt === "number" ? r.createdAt : updatedAt,
    updatedAt,
    submitting:
      r.submitting && typeof r.submitting === "object" && typeof (r.submitting as { startedAt?: unknown }).startedAt === "number"
        ? { startedAt: (r.submitting as { startedAt: number }).startedAt }
        : null,
  };
  return { draft, upgraded };
}

/**
 * Decide whether one more write is allowed in the current minute window.
 * Deterministic: given the same stored state and timestamp, it always
 * returns the same decision, which is what makes the Durable Object exact.
 */
export function checkRateLimit(state: RateState | undefined, now: number): RateDecision {
  if (!state || now - state.windowStart >= RATE_WINDOW_MS) {
    return { allowed: true, state: { windowStart: now, count: 1 }, remaining: RATE_LIMIT - 1, retryAfterMs: 0 };
  }
  if (state.count >= RATE_LIMIT) {
    return { allowed: false, state, remaining: 0, retryAfterMs: Math.max(0, state.windowStart + RATE_WINDOW_MS - now) };
  }
  const next: RateState = { windowStart: state.windowStart, count: state.count + 1 };
  return { allowed: true, state: next, remaining: RATE_LIMIT - next.count, retryAfterMs: 0 };
}
