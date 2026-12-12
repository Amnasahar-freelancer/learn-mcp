/**
 * UserState Durable Object: one instance per signed-in user.
 *
 * The name is built from the verified company and user IDs by the caller
 * (org:<orgId>:user:<userId>), never from tool input. Because every request for
 * one name reaches the same object and is handled in turn, the draft and the
 * rate-limit counter are strongly consistent: two parallel write calls cannot
 * both read a stale count.
 *
 * The object speaks a tiny JSON command protocol over fetch so the MCP tools
 * never depend on RPC details. The Worker's /mcp handler stays stateless
 * (createMcpHandler); only this object holds application state.
 */
import { DurableObject } from "cloudflare:workers";
import {
  type Draft,
  type DraftItem,
  type RateState,
  type RateDecision,
  DRAFT_TTL_MS,
  checkRateLimit,
  emptyDraft,
  isDraftStale,
  mergeDraftItem,
} from "./user-state-core.js";

const DRAFT_KEY = "draft";
const RATE_KEY = "rate";

type Command =
  | { op: "getDraft" }
  | { op: "addItem"; item: DraftItem }
  | { op: "setCustomer"; customerId: string }
  | { op: "clearDraft" }
  | { op: "takeDraft" }
  | { op: "checkRateLimit" };

export class UserState extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    let cmd: Command;
    try {
      cmd = (await request.json()) as Command;
    } catch {
      return Response.json({ error: "bad_request" }, { status: 400 });
    }

    const now = Date.now();

    switch (cmd.op) {
      case "getDraft": {
        const draft = await this.readDraft(now);
        return Response.json({ draft });
      }
      case "addItem": {
        const current = (await this.readDraft(now)) ?? emptyDraft(now);
        const draft = mergeDraftItem(current, cmd.item, now);
        await this.saveDraft(draft);
        return Response.json({ draft });
      }
      case "setCustomer": {
        const current = (await this.readDraft(now)) ?? emptyDraft(now);
        const draft: Draft = { ...current, customer_id: cmd.customerId, updatedAt: now };
        await this.saveDraft(draft);
        return Response.json({ draft });
      }
      case "clearDraft": {
        await this.ctx.storage.delete(DRAFT_KEY);
        await this.ctx.storage.deleteAlarm();
        return Response.json({ cleared: true });
      }
      case "takeDraft": {
        const draft = await this.readDraft(now);
        return Response.json({ draft });
      }
      case "checkRateLimit": {
        const decision = await this.checkRate(now);
        return Response.json(decision);
      }
      default:
        return Response.json({ error: "unknown_op" }, { status: 400 });
    }
  }

  private async readDraft(now: number): Promise<Draft | null> {
    const draft = await this.ctx.storage.get<Draft>(DRAFT_KEY);
    if (isDraftStale(draft, now)) {
      await this.ctx.storage.delete(DRAFT_KEY);
      await this.ctx.storage.deleteAlarm();
      return null;
    }
    return draft ?? null;
  }

  private async saveDraft(draft: Draft): Promise<void> {
    await this.ctx.storage.put(DRAFT_KEY, draft);
    // The alarm clears the draft if it is not touched again before it expires.
    await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
  }

  private async checkRate(now: number): Promise<RateDecision> {
    const state = await this.ctx.storage.get<RateState>(RATE_KEY);
    const decision = checkRateLimit(state, now);
    // Persist the advanced state (the counter or a fresh window). When denied,
    // the state is unchanged, so nothing is rewritten.
    if (decision.allowed || !state || now - state.windowStart >= 60_000) {
      await this.ctx.storage.put(RATE_KEY, decision.state);
    }
    return decision;
  }

  /**
   * Alarm: the object sets this for itself when a draft is saved. If it fires
   * and the draft is stale, the draft is removed. If there is no draft, there
   * is nothing to do; the object simply goes idle until the next request.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    const draft = await this.ctx.storage.get<Draft>(DRAFT_KEY);
    if (draft && isDraftStale(draft, now)) {
      await this.ctx.storage.delete(DRAFT_KEY);
    }
  }
}
