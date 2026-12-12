// The UserState object's pure logic: the rate limiter, draft changes, the
// staleness rule the alarm uses, the submit lock and the upgrade of drafts
// stored by the first Step 11 build.
import { describe, expect, it } from "vitest";
import {
  DRAFT_TTL_MS,
  MAX_DRAFT_LINES,
  MAX_ITEM_QUANTITY,
  RATE_LIMIT,
  RATE_WINDOW_MS,
  SUBMIT_LOCK_MS,
  addToDraft,
  checkRateLimit,
  draftIsSubmittable,
  emptyDraft,
  isDraftStale,
  isSubmitLocked,
  normalizeDraft,
  type RateState,
} from "../src/user-state-core.js";

const T0 = 1_000_000;
const ID = "draft-0001";

describe("rate limiter", () => {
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
    expect(denied.state).toEqual(state); // a denied call does not change the count
  });

  it("resets the window once a minute has passed", () => {
    const state: RateState = { windowStart: T0, count: RATE_LIMIT };
    expect(checkRateLimit(state, T0 + RATE_WINDOW_MS - 1).allowed).toBe(false);
    const reset = checkRateLimit(state, T0 + RATE_WINDOW_MS);
    expect(reset.allowed).toBe(true);
    expect(reset.state.count).toBe(1);
  });

  it("counts 25 calls handled in turn against one stored value: 20 pass", () => {
    // How the object sees calls: one after another against the same stored
    // state. Truly simultaneous calls are tested in test/workers/.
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

describe("draft changes", () => {
  it("sums quantities for the same SKU, appends new ones and sets the customer", () => {
    let draft = emptyDraft(T0, ID);
    let r = addToDraft(draft, { sku: "WID-A", quantity: 2 }, "alice@example.com", T0 + 1);
    expect(r.ok).toBe(true);
    draft = r.draft;
    r = addToDraft(draft, { sku: "WID-A", quantity: 3 }, undefined, T0 + 2);
    draft = r.draft;
    r = addToDraft(draft, { sku: "WID-B", quantity: 1 }, undefined, T0 + 3);
    draft = r.draft;
    expect(draft.items).toEqual([
      { sku: "WID-A", quantity: 5 },
      { sku: "WID-B", quantity: 1 },
    ]);
    expect(draft.customer_email).toBe("alice@example.com");
    expect(draft.updatedAt).toBe(T0 + 3);
    expect(draft.draftId).toBe(ID);
  });

  it("refuses (never silently caps) a quantity over the limit or a 21st product", () => {
    const full = addToDraft(emptyDraft(T0, ID), { sku: "WID-A", quantity: MAX_ITEM_QUANTITY }, undefined, T0);
    expect(full.ok).toBe(true);
    const over = addToDraft(full.draft, { sku: "WID-A", quantity: 1 }, undefined, T0);
    expect(over).toMatchObject({ ok: false, error: "quantity_too_large" });
    expect(over.draft.items[0].quantity).toBe(MAX_ITEM_QUANTITY);

    let draft = emptyDraft(T0, ID);
    for (let i = 0; i < MAX_DRAFT_LINES; i++) draft = addToDraft(draft, { sku: `SKU-${i}`, quantity: 1 }, undefined, T0).draft;
    expect(addToDraft(draft, { sku: "ONE-MORE", quantity: 1 }, undefined, T0)).toMatchObject({ ok: false, error: "too_many_lines" });
  });

  it("is submittable only with a customer and at least one item", () => {
    const empty = emptyDraft(T0, ID);
    expect(draftIsSubmittable(empty)).toBe(false);
    const withItem = addToDraft(empty, { sku: "WID-A", quantity: 1 }, undefined, T0).draft;
    expect(draftIsSubmittable(withItem)).toBe(false);
    expect(draftIsSubmittable({ ...withItem, customer_email: "a@b.test" })).toBe(true);
  });
});

describe("staleness and the submit lock", () => {
  it("is stale from exactly 24 hours untouched (the alarm fires at that moment)", () => {
    const draft = emptyDraft(T0, ID);
    expect(isDraftStale(draft, T0 + DRAFT_TTL_MS - 1)).toBe(false);
    expect(isDraftStale(draft, T0 + DRAFT_TTL_MS)).toBe(true);
  });

  it("holds the draft while a submit runs, and lets go after the lock time", () => {
    const held = { ...emptyDraft(T0, ID), submitting: { startedAt: T0 } };
    expect(isSubmitLocked(held, T0 + SUBMIT_LOCK_MS - 1)).toBe(true);
    expect(isSubmitLocked(held, T0 + SUBMIT_LOCK_MS)).toBe(false);
    expect(isSubmitLocked(emptyDraft(T0, ID), T0)).toBe(false);
  });
});

describe("drafts stored by the first Step 11 build", () => {
  it("upgrades product_id to sku, gives the draft an ID, and asks for the customer again", () => {
    const old = { customer_id: "42", items: [{ product_id: "WID-A", quantity: 2 }], updatedAt: T0 };
    const { draft, upgraded } = normalizeDraft(old, T0 + 5, () => "new-draft-id");
    expect(upgraded).toBe(true);
    expect(draft).toMatchObject({ draftId: "new-draft-id", customer_email: null, items: [{ sku: "WID-A", quantity: 2 }], updatedAt: T0 });
  });

  it("leaves a current draft as it is, and ignores anything that isn't a draft", () => {
    const current = { ...emptyDraft(T0, ID), items: [{ sku: "WID-A", quantity: 1 }] };
    expect(normalizeDraft(current, T0, () => "x")).toEqual({ draft: current, upgraded: false });
    expect(normalizeDraft(undefined, T0, () => "x").draft).toBeNull();
    expect(normalizeDraft("nonsense", T0, () => "x").draft).toBeNull();
  });
});
