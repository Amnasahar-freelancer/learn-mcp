/**
 * Pure logic for the UserState Durable Object.
 *
 * Kept free of any runtime import so it can be unit-tested in plain Node.
 * The Durable Object (src/user-state.ts) is only a thin storage wrapper around
 * these functions; because one object handles a key's requests in turn, the
 * read/modify/write in the object is serialized and the counts are exact.
 */

export type DraftItem = { product_id: string; quantity: number };

export type Draft = {
  customer_id: string | null;
  items: DraftItem[];
  updatedAt: number;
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

/** Max quantity of a single product in a draft line. */
export const MAX_ITEM_QUANTITY = 1000;

export function emptyDraft(now: number): Draft {
  return { customer_id: null, items: [], updatedAt: now };
}

/**
 * Add an item to a draft, summing the quantity if the product is already there.
 * Quantities are capped at MAX_ITEM_QUANTITY. Returns a new draft object.
 */
export function mergeDraftItem(draft: Draft, item: DraftItem, now: number): Draft {
  const items = draft.items.map((i) => ({ ...i }));
  const existing = items.find((i) => i.product_id === item.product_id);
  if (existing) {
    existing.quantity = Math.min(MAX_ITEM_QUANTITY, existing.quantity + item.quantity);
  } else {
    items.push({ product_id: item.product_id, quantity: Math.min(MAX_ITEM_QUANTITY, item.quantity) });
  }
  return { ...draft, items, updatedAt: now };
}

export function isDraftStale(draft: Draft | undefined | null, now: number): boolean {
  return !!draft && now - draft.updatedAt > DRAFT_TTL_MS;
}

/** A draft can be submitted only with a customer and at least one item. */
export function draftIsSubmittable(draft: Draft | null): draft is Draft & { customer_id: string } {
  return !!draft && !!draft.customer_id && draft.items.length > 0;
}

/**
 * Decide whether one more write is allowed in the current minute window.
 * This is deterministic: given the same stored state and timestamp, it always
 * returns the same decision, which is what makes the Durable Object exact.
 */
export function checkRateLimit(state: RateState | undefined, now: number): RateDecision {
  if (!state || now - state.windowStart >= RATE_WINDOW_MS) {
    return {
      allowed: true,
      state: { windowStart: now, count: 1 },
      remaining: RATE_LIMIT - 1,
      retryAfterMs: 0,
    };
  }

  if (state.count >= RATE_LIMIT) {
    return {
      allowed: false,
      state,
      remaining: 0,
      retryAfterMs: Math.max(0, state.windowStart + RATE_WINDOW_MS - now),
    };
  }

  const next: RateState = { windowStart: state.windowStart, count: state.count + 1 };
  return { allowed: true, state: next, remaining: RATE_LIMIT - next.count, retryAfterMs: 0 };
}
