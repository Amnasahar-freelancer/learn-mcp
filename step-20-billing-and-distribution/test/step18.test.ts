// Step 18: production and staging are separate, and the queue handler routes
// by role so the same code works in both.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { queueRole } from "../src/queue-names.js";

type Cfg = Record<string, any>; // the parsed wrangler.jsonc: any keeps the test short
const raw = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
// Every comment in wrangler.jsonc is on a line of its own.
const cfg: Cfg = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ""));
const prod = cfg;
const staging: Cfg = cfg.env.staging;

/** Every resource name or ID a config binds. */
function resources(c: Cfg): string[] {
  return [
    ...c.d1_databases.flatMap((d: Cfg) => [d.database_name]),
    ...c.kv_namespaces.map((k: Cfg) => `kv:${k.id}`),
    ...c.hyperdrive.map((h: Cfg) => `hd:${h.id}`),
    ...c.queues.producers.map((q: Cfg) => q.queue),
    ...c.queues.consumers.map((q: Cfg) => q.queue),
    ...c.workflows.map((w: Cfg) => w.name),
  ];
}

describe("environments", () => {
  it("staging binds every binding production has", () => {
    const names = (c: Cfg) =>
      [
        ...c.d1_databases.map((d: Cfg) => d.binding),
        ...c.kv_namespaces.map((k: Cfg) => k.binding),
        ...c.hyperdrive.map((h: Cfg) => h.binding),
        c.ai.binding,
        ...c.durable_objects.bindings.map((b: Cfg) => b.name),
        ...c.queues.producers.map((q: Cfg) => q.binding),
        ...c.workflows.map((w: Cfg) => w.binding),
      ].sort();
    expect(names(staging)).toEqual(names(prod));
  });

  it("staging shares no named resource with production", () => {
    const shared = resources(staging).filter((r) => resources(prod).includes(r) && !/0{32}$/.test(r));
    expect(shared).toEqual([]);
    for (const r of resources(staging).filter((x) => !x.includes(":"))) expect(r).toMatch(/^learn-mcp-step-20-staging-/);
  });

  it("every queue name in both environments maps to a role this Worker handles", () => {
    for (const c of [prod, staging]) for (const q of c.queues.consumers) expect(queueRole(q.queue)).not.toBeNull();
  });
});

describe("queueRole", () => {
  it("routes production and staging queues by role", () => {
    expect(queueRole("learn-mcp-step-20-events")).toBe("events");
    expect(queueRole("learn-mcp-step-20-staging-events-dlq")).toBe("events-dlq");
    expect(queueRole("learn-mcp-step-20-order-imports")).toBe("order-imports");
    expect(queueRole("learn-mcp-step-20-staging-order-imports-dlq")).toBe("order-imports-dlq");
  });

  it("refuses another step's or another Worker's queue", () => {
    expect(queueRole("learn-mcp-step-17-events")).toBeNull();
    expect(queueRole("someone-else-events")).toBeNull();
    expect(queueRole("learn-mcp-step-20-events-extra")).toBeNull();
  });
});
