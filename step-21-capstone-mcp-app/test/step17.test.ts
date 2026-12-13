// Step 17: the observability helpers, the architecture check and the eval set.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { currentRequestId, span, spanSink, withRequest, type SpanLine } from "../src/observability.js";
import { auditSink, type AuditLine } from "../src/security.js";
import { checkTree } from "../scripts/check-architecture.mjs";
import { parseRpcBody, scoreChoice, validatePrompts } from "../evals/lib.mjs";

const original = { span: spanSink.write, audit: auditSink.write };
afterEach(() => {
  spanSink.write = original.span;
  auditSink.write = original.audit;
});

describe("observability", () => {
  it("a span logs its name, duration, outcome and the request ID", async () => {
    const lines: SpanLine[] = [];
    spanSink.write = (l) => void lines.push(l);
    await withRequest("req-1", () => span("db.transaction", { tier: "shared" }, async () => 42));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ span: "db.transaction", requestId: "req-1", ok: true, tier: "shared" });
    expect(typeof lines[0]!.ms).toBe("number");
  });

  it("a failed span is logged with a redacted error and still throws", async () => {
    const lines: SpanLine[] = [];
    spanSink.write = (l) => void lines.push(l);
    const failing = span("queue.send", {}, async () => {
      throw new Error("connect failed postgresql://u:hunter2@db.example/x");
    });
    await expect(failing).rejects.toThrow();
    expect(lines[0]).toMatchObject({ span: "queue.send", ok: false });
    expect(JSON.stringify(lines[0])).not.toContain("hunter2");
  });

  it("request IDs don't leak between concurrent requests", async () => {
    const seen: (string | null)[] = [];
    await Promise.all(
      ["a", "b"].map((id) =>
        withRequest(id, async () => {
          await new Promise((r) => setTimeout(r, id === "a" ? 10 : 1));
          seen.push(`${id}:${currentRequestId()}`);
        }),
      ),
    );
    expect(seen.sort()).toEqual(["a:a", "b:b"]);
    expect(currentRequestId()).toBeNull();
  });

  it("the audit line type carries the request ID", () => {
    const line: AuditLine = { audit: 1, at: "", requestId: "r", orgId: "o", userId: "u", tool: "t", outcome: "ok", ms: 1 };
    expect(line.requestId).toBe("r");
  });
});

describe("architecture check", () => {
  const fixture = () => {
    const root = mkdtempSync(join(tmpdir(), "arch-"));
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "widgets/src"), { recursive: true });
    writeFileSync(join(root, "src/db.ts"), 'import { Client } from "pg";\nawait c.query("SELECT set_config($1)");\n');
    return root;
  };

  it("passes on this server's own code", () => {
    expect(checkTree()).toEqual([]);
  });

  it("fails on a direct driver import in a tool (the planted violation)", () => {
    const root = fixture();
    writeFileSync(join(root, "src/orders.ts"), 'import { Client } from "pg";\n');
    const v = checkTree(root);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ rule: "R1 driver-in-db-only", file: "src/orders.ts", line: 1 });
  });

  it("fails on orgId in a tool input, but not in a queue envelope", () => {
    const root = fixture();
    writeFileSync(join(root, "src/tool.ts"), 'const listInput = z.object({\n  orgId: z.string(),\n});\nconst envelopeSchema = z.object({\n  orgId: z.string(),\n});\n');
    const v = checkTree(root);
    expect(v.map((x: { line: number }) => x.line)).toEqual([2]);
  });

  it("fails (does not pass) when a folder is missing", () => {
    const root = mkdtempSync(join(tmpdir(), "arch-"));
    mkdirSync(join(root, "src"));
    expect(() => checkTree(root)).toThrow(/folder missing/);
  });
});

describe("eval set", () => {
  const prompts = JSON.parse(readFileSync(new URL("../evals/prompts.json", import.meta.url), "utf8"));
  // Every tool this server registers, read from the source.
  const src = new URL("../src/", import.meta.url);
  const names = new Set<string>();
  for (const f of readdirSync(src)) {
    if (!f.endsWith(".ts")) continue;
    const text = readFileSync(new URL(f, src), "utf8");
    for (const m of text.matchAll(/register(?:App)?Tool\(\s*(?:server,\s*)?"([a-z_]+)"/g)) names.add(m[1]!);
  }

  it("has 30 valid prompts, each naming a tool the server really has", () => {
    expect(names.size).toBeGreaterThan(20);
    expect(validatePrompts(prompts, names)).toEqual([]);
  });

  it("step 19: the 20 dashboard prompts are valid and name real tools and widgets", () => {
    const dash = JSON.parse(readFileSync(new URL("../evals/dashboard-prompts.json", import.meta.url), "utf8"));
    expect(validatePrompts(dash, names, 20)).toEqual([]);
    const widgets = readFileSync(new URL("../src/widgets.ts", import.meta.url), "utf8");
    for (const p of dash.filter((q: { widget?: string }) => q.widget)) expect(widgets).toContain(`"${p.widget}"`);
    expect(dash.filter((q: { expectedTool: string }) => q.expectedTool === "show_dashboard").length).toBeGreaterThanOrEqual(10);
    // An expected array passes when the model chose at least those panels.
    const p = { expectedTool: "show_dashboard", expectedArgs: { panels: ["top_products"] } };
    expect(scoreChoice(p, { name: "show_dashboard", input: { panels: ["revenue_by_month", "top_products"] } }).pass).toBe(true);
    expect(scoreChoice(p, { name: "show_dashboard", input: { panels: ["revenue_by_month"] } }).pass).toBe(false);
  });

  it("step 21: the 25 inventory prompts are valid and name real tools and widgets", () => {
    const inv = JSON.parse(readFileSync(new URL("../evals/inventory-prompts.json", import.meta.url), "utf8"));
    expect(validatePrompts(inv, names, 25)).toEqual([]);
    const widgets = readFileSync(new URL("../src/widgets.ts", import.meta.url), "utf8");
    for (const p of inv.filter((q: { widget?: string }) => q.widget)) expect(widgets).toContain(`"${p.widget}"`);
    expect(new Set(inv.map((q: { who: string }) => q.who))).toEqual(new Set(["staff", "manager"]));
  });

  it("each expected widget is one the server registers", () => {
    const widgets = readFileSync(new URL("../src/widgets.ts", import.meta.url), "utf8");
    for (const p of prompts.filter((q: { widget?: string }) => q.widget)) expect(widgets).toContain(`"${p.widget}"`);
  });

  it("scores a choice by tool and expected arguments", () => {
    const p = { expectedTool: "get_sales_summary", expectedArgs: { group_by: "month" } };
    expect(scoreChoice(p, { name: "get_sales_summary", input: { group_by: "month" } }).pass).toBe(true);
    expect(scoreChoice(p, { name: "get_sales_summary", input: { group_by: "product" } }).pass).toBe(false);
    expect(scoreChoice(p, { name: "list_orders", input: {} }).reason).toBe("called list_orders");
    expect(scoreChoice(p, null).pass).toBe(false);
  });

  it("reads a tools/list answer sent as JSON or as an SSE stream", () => {
    expect(parseRpcBody("application/json", '{"result":{"tools":[]}}')).toEqual({ result: { tools: [] } });
    expect(parseRpcBody("text/event-stream", 'event: message\ndata: {"result":{"tools":[1]}}\n\n')).toEqual({ result: { tools: [1] } });
  });
});
