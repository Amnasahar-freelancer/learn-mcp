/**
 * UserState Durable Object (step 11): one instance per signed-in user.
 *
 * The name is built by the caller from the verified company and user IDs
 * (org:<orgId>:user:<userId>, see tenantObjectName), never from tool input.
 * Every request for one name reaches the same object, which handles them in
 * turn, so the draft and the rate-limit counter are strongly consistent: two
 * parallel write calls cannot both read a stale count.
 *
 * The object speaks a small JSON command protocol over fetch, checked with
 * Zod. It is reachable only through the USER_STATE binding, never from the
 * internet. The Worker's /mcp handler stays stateless (createMcpHandler);
 * only this object holds application state.
 */
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import {
  type Draft,
  type RateDecision,
  type RateState,
  DRAFT_TTL_MS,
  MAX_ITEM_QUANTITY,
  RATE_WINDOW_MS,
  SUBMIT_LOCK_MS,
  addToDraft,
  checkRateLimit,
  draftIsSubmittable,
  emptyDraft,
  isDraftStale,
  isSubmitLocked,
  normalizeDraft,
} from "./user-state-core.js";

const DRAFT_KEY = "draft";
const RATE_KEY = "rate";

const draftId = z.string().regex(/^[A-Za-z0-9-]{8,64}$/);

export const userStateCommand = z.discriminatedUnion("op", [
  z.object({ op: z.literal("getDraft") }),
  z.object({
    op: z.literal("addItem"),
    item: z.object({ sku: z.string().min(1).max(64), quantity: z.number().int().min(1).max(MAX_ITEM_QUANTITY) }),
    customerEmail: z.string().min(3).max(254).optional(),
  }),
  z.object({ op: z.literal("clearDraft") }),
  z.object({ op: z.literal("beginSubmit") }),
  z.object({ op: z.literal("finishSubmit"), draftId }),
  z.object({ op: z.literal("abortSubmit"), draftId }),
  z.object({ op: z.literal("checkRateLimit") }),
  // Step 20: the company's monthly usage, in the company-wide object org:<orgId>.
  z.object({ op: z.literal("consumeUsage"), period: z.string().regex(/^\d{4}-\d{2}$/), limit: z.number().int().min(1), units: z.number().int().min(1).max(1000) }),
  z.object({ op: z.literal("getUsage"), period: z.string().regex(/^\d{4}-\d{2}$/) }),
]);

export type UserStateCommand = z.infer<typeof userStateCommand>;

/** What a command answers. `error` is a business outcome (HTTP 200), not a failure. */
export type UserStateReply = {
  draft?: Draft | null;
  cleared?: boolean;
  error?: "submit_in_progress" | "draft_incomplete" | "too_many_lines" | "quantity_too_large";
  retryAfterMs?: number;
  /** Step 20: usage this month, and whether the units were spent. */
  used?: number;
  ok?: boolean;
} & Partial<RateDecision>;

export class UserState extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
    const parsed = userStateCommand.safeParse(body);
    if (!parsed.success) return Response.json({ error: "bad_request" }, { status: 400 });
    return Response.json(await this.run(parsed.data, Date.now()));
  }

  /** One command, start to finish. Exported for the runtime tests. */
  async run(cmd: UserStateCommand, now: number): Promise<UserStateReply> {
    switch (cmd.op) {
      case "getDraft":
        return { draft: await this.readDraft(now) };

      case "addItem": {
        const current = (await this.readDraft(now)) ?? emptyDraft(now, crypto.randomUUID());
        if (isSubmitLocked(current, now)) return this.locked(current, now);
        const result = addToDraft(current, cmd.item, cmd.customerEmail, now);
        if (!result.ok) return { error: result.error, draft: current };
        await this.saveDraft(result.draft);
        return { draft: result.draft };
      }

      case "clearDraft": {
        const current = await this.readDraft(now);
        if (isSubmitLocked(current, now)) return this.locked(current, now);
        await this.ctx.storage.delete(DRAFT_KEY);
        await this.ctx.storage.deleteAlarm();
        return { cleared: true };
      }

      case "beginSubmit": {
        const current = await this.readDraft(now);
        if (!draftIsSubmittable(current)) return { error: "draft_incomplete", draft: current };
        if (isSubmitLocked(current, now)) return this.locked(current, now);
        // Holding the draft does not count as a change: its TTL is not extended.
        const held: Draft = { ...current, submitting: { startedAt: now } };
        await this.ctx.storage.put(DRAFT_KEY, held);
        return { draft: held };
      }

      case "finishSubmit": {
        // Clear only the draft that was submitted, never one started since.
        const current = await this.readDraft(now);
        if (current && current.draftId === cmd.draftId) {
          await this.ctx.storage.delete(DRAFT_KEY);
          await this.ctx.storage.deleteAlarm();
          return { cleared: true };
        }
        return { cleared: false };
      }

      case "abortSubmit": {
        const current = await this.readDraft(now);
        if (current && current.draftId === cmd.draftId && current.submitting) {
          await this.ctx.storage.put(DRAFT_KEY, { ...current, submitting: null });
        }
        return { draft: current && current.draftId === cmd.draftId ? { ...current, submitting: null } : current };
      }

      case "checkRateLimit":
        return await this.checkRate(now);

      // Step 20: one request at a time per object, so a read-then-write here
      // can't be raced: twenty parallel calls can't spend past the limit.
      case "consumeUsage": {
        const key = `usage:${cmd.period}`;
        const used = (await this.ctx.storage.get<number>(key)) ?? 0;
        if (used + cmd.units > cmd.limit) return { ok: false, used };
        await this.ctx.storage.put(key, used + cmd.units);
        return { ok: true, used: used + cmd.units };
      }

      case "getUsage":
        return { used: (await this.ctx.storage.get<number>(`usage:${cmd.period}`)) ?? 0 };
    }
  }

  private locked(draft: Draft | null, now: number): UserStateReply {
    const startedAt = draft?.submitting?.startedAt ?? now;
    return { error: "submit_in_progress", retryAfterMs: Math.max(0, startedAt + SUBMIT_LOCK_MS - now), draft };
  }

  private async readDraft(now: number): Promise<Draft | null> {
    const raw = await this.ctx.storage.get(DRAFT_KEY);
    const { draft, upgraded } = normalizeDraft(raw, now, () => crypto.randomUUID());
    if (!draft) return null;
    if (isDraftStale(draft, now)) {
      await this.ctx.storage.delete(DRAFT_KEY);
      await this.ctx.storage.deleteAlarm();
      return null;
    }
    if (upgraded) await this.ctx.storage.put(DRAFT_KEY, draft);
    return draft;
  }

  private async saveDraft(draft: Draft): Promise<void> {
    await this.ctx.storage.put(DRAFT_KEY, draft);
    // The alarm clears the draft if it is not touched again before it expires.
    await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
  }

  private async checkRate(now: number): Promise<RateDecision> {
    const state = await this.ctx.storage.get<RateState>(RATE_KEY);
    const decision = checkRateLimit(state, now);
    // A denied call leaves the stored state as it was; an allowed one advances it.
    if (decision.allowed) await this.ctx.storage.put(RATE_KEY, decision.state);
    return decision;
  }

  /**
   * The alarm the object set for itself when the draft last changed. A stale
   * draft is removed; a draft changed since is kept and the alarm re-armed for
   * its new expiry. An expired rate window is dropped too, and when nothing is
   * left the object's storage is emptied. With no requests and no alarm, the
   * object is evicted from memory; its storage stays until it is deleted.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    const { draft } = normalizeDraft(await this.ctx.storage.get(DRAFT_KEY), now, () => crypto.randomUUID());
    let hasDraft = false;
    if (draft) {
      if (isDraftStale(draft, now)) {
        await this.ctx.storage.delete(DRAFT_KEY);
      } else {
        hasDraft = true;
        await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
      }
    }
    const rate = await this.ctx.storage.get<RateState>(RATE_KEY);
    const rateExpired = !rate || now - rate.windowStart >= RATE_WINDOW_MS;
    if (rate && rateExpired) await this.ctx.storage.delete(RATE_KEY);
    if (!hasDraft && rateExpired) await this.ctx.storage.deleteAll();
  }
}
