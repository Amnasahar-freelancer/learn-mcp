// The UserState Durable Object in the real Workers runtime (workerd). These
// tests prove what the node-side suite can only model: calls that truly
// arrive at the same moment, the alarm the runtime fires, and per-name storage.
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

type Reply = Record<string, any>;
const ns = (env as any).USER_STATE;

function stub(name: string) {
  return ns.getByName(name);
}

async function send(s: any, cmd: unknown): Promise<{ status: number; body: Reply }> {
  const res: Response = await s.fetch("https://user-state.internal/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(cmd),
  });
  return { status: res.status, body: (await res.json()) as Reply };
}

const DAY = 24 * 60 * 60 * 1000;

describe("UserState in the Workers runtime", () => {
  it("allows exactly 20 of 25 truly simultaneous write checks for one user", async () => {
    const s = stub("org:org-rl:user:u1");
    const replies = await Promise.all(Array.from({ length: 25 }, () => send(s, { op: "checkRateLimit" })));
    const allowed = replies.filter((r) => r.body.allowed === true);
    const denied = replies.filter((r) => r.body.allowed === false);
    expect(allowed).toHaveLength(20);
    expect(denied).toHaveLength(5);
    for (const d of denied) {
      expect(d.body.retryAfterMs).toBeGreaterThan(0);
      expect(d.body.retryAfterMs).toBeLessThanOrEqual(60_000);
    }
    // Another user in the same company has their own, untouched limit.
    const other = await send(stub("org:org-rl:user:u2"), { op: "checkRateLimit" });
    expect(other.body).toMatchObject({ allowed: true, remaining: 19 });
  });

  it("never shares state between the same user ID in two companies", async () => {
    await send(stub("org:org-a:user:same"), { op: "addItem", item: { sku: "WID-A", quantity: 2 }, customerEmail: "a@a.test" });
    const b = await send(stub("org:org-b:user:same"), { op: "getDraft" });
    expect(b.body.draft).toBeNull();
    const a = await send(stub("org:org-a:user:same"), { op: "getDraft" });
    expect(a.body.draft.items).toEqual([{ sku: "WID-A", quantity: 2 }]);
  });

  it("sets an alarm with each change, and the alarm clears a draft untouched for 24 hours", async () => {
    const s = stub("org:org-alarm:user:stale");
    await send(s, { op: "addItem", item: { sku: "WID-A", quantity: 1 } });
    const alarm = await runInDurableObject(s, async (_i: unknown, state: any) => state.storage.getAlarm());
    expect(alarm).toBeGreaterThan(Date.now() + DAY - 60_000);

    // Make the draft a day and a minute old, then let the runtime fire the alarm.
    await runInDurableObject(s, async (_i: unknown, state: any) => {
      const d = await state.storage.get("draft");
      await state.storage.put("draft", { ...d, updatedAt: Date.now() - DAY - 60_000 });
    });
    expect(await runDurableObjectAlarm(s)).toBe(true);
    const after = await runInDurableObject(s, async (_i: unknown, state: any) => state.storage.get("draft"));
    expect(after).toBeUndefined();
  });

  it("keeps a draft changed since the alarm was set, and re-arms for its new expiry", async () => {
    const s = stub("org:org-alarm:user:fresh");
    await send(s, { op: "addItem", item: { sku: "WID-A", quantity: 1 } });
    expect(await runDurableObjectAlarm(s)).toBe(true);
    const { body } = await send(s, { op: "getDraft" });
    expect(body.draft.items).toHaveLength(1);
    const alarm = await runInDurableObject(s, async (_i: unknown, state: any) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
  });

  it("lets only one of two simultaneous submits hold the draft", async () => {
    const s = stub("org:org-sub:user:u1");
    await send(s, { op: "addItem", item: { sku: "WID-A", quantity: 3 }, customerEmail: "a@a.test" });
    const [one, two] = await Promise.all([send(s, { op: "beginSubmit" }), send(s, { op: "beginSubmit" })]);
    const outcomes = [one.body, two.body];
    expect(outcomes.filter((o) => !o.error && o.draft?.submitting)).toHaveLength(1);
    expect(outcomes.filter((o) => o.error === "submit_in_progress")).toHaveLength(1);

    // While held, the draft can't change; finishing clears only that draft.
    const add = await send(s, { op: "addItem", item: { sku: "WID-B", quantity: 1 } });
    expect(add.body.error).toBe("submit_in_progress");
    const draftId = (one.body.draft ?? two.body.draft).draftId;
    expect((await send(s, { op: "finishSubmit", draftId })).body.cleared).toBe(true);
    expect((await send(s, { op: "getDraft" })).body.draft).toBeNull();
  });

  it("refuses commands that are not part of its protocol", async () => {
    const s = stub("org:org-bad:user:u1");
    expect((await send(s, { op: "deleteEverything" })).status).toBe(400);
    expect((await send(s, { op: "addItem", item: { sku: "WID-A", quantity: 5000 } })).status).toBe(400);
  });
});
