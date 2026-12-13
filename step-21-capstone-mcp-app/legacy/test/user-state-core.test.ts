import { describe, expect, it } from "vitest";
import {
  RATE_LIMIT,
  RATE_WINDOW_MS,
  DRAFT_TTL_MS,
  checkRateLimit,
  emptyDraft,
  mergeDraftItem,
  isDraftStale,
  draftIsSubmittable,
  type RateState,
} from "../src/user-state-core.js";

const T0 = 1_000_000;

describe("UserState rate limiter", () => {
  it("allows exactly 20 writes in one window, then denies the 21st with a retry time", () => {
    let state: RateState | undefined;
    let now = T0;

    for (let i = 0; i < RATE_LIMIT; i++) {
      const d = checkRateLimit(state, now);
      expect(d.allowed).toBe(true);
      state = d.state;
      now += 100;
    }

    const denied = checkRateLimit(state, now);
    expect(denied.allowed).toBe(false);
    expect(denied.remaining).toBe(0);
    expect(denied.retryAfterMs).toBeGreaterThan(0);
    expect(denied.retryAfterMs).toBeLessThanOrEqual(RATE_WINDOW_MS);
  });

  it("resets the window once a minute has passed", () => {
    const state: RateState = { windowStart: T0, count: RATE_LIMIT };
    const stillBlocked = checkRateLimit(state, T0 + RATE_WINDOW_MS - 1);
    expect(stillBlocked.allowed).toBe(false);

    const reset = checkRateLimit(state, T0 + RATE_WINDOW_MS);
    expect(reset.allowed).toBe(true);
    expect(reset.state.count).toBe(1);
  });

  it("counts simultaneous calls against the same state, not stale copies", () => {
    // This models the Durable Object handling calls in turn against one stored
    // value: 25 synchronous calls can only pass the first 20.
    let state: RateState | undefined;
    let allowed = 0;
    for (let i = 0; i < 25; i++) {
      const d = checkRateLimit(state, T0 + i);
      state = d.state;
      if (d.allowed) allowed++;
    }
    expect(allowed).toBe(RATE_LIMIT);
  });
});

describe("Draft order logic", () => {
  it("sums quantities for the same product and appends new products", () => {
    let draft = emptyDraft(T0);
    draft = mergeDraftItem(draft, { product_id: "p1", quantity: 2 }, T0);
    draft = mergeDraftItem(draft, { product_id: "p1", quantity: 3 }, T0 + 1);
    draft = mergeDraftItem(draft, { product_id: "p2", quantity: 1 }, T0 + 2);

    expect(draft.items).toEqual([
      { product_id: "p1", quantity: 5 },
      { product_id: "p2", quantity: 1 },
    ]);
    expect(draft.updatedAt).toBe(T0 + 2);
  });

  it("only becomes submittable with a customer and at least one item", () => {
    const empty = emptyDraft(T0);
    expect(draftIsSubmittable(empty)).toBe(false);

    const withItem = mergeDraftItem(empty, { product_id: "p1", quantity: 1 }, T0);
    expect(draftIsSubmittable(withItem)).toBe(false);

    const withCustomer = { ...withItem, customer_id: "c1" };
    expect(draftIsSubmittable(withCustomer)).toBe(true);
  });

  it("marks a draft stale only after a full day untouched", () => {
    const draft = mergeDraftItem(emptyDraft(T0), { product_id: "p1", quantity: 1 }, T0);
    expect(isDraftStale(draft, T0 + DRAFT_TTL_MS - 1)).toBe(false);
    expect(isDraftStale(draft, T0 + DRAFT_TTL_MS + 1)).toBe(true);
  });
});
