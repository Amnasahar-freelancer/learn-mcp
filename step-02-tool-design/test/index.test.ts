import { describe, expect, it } from "vitest";
import { createServer, type NotesKV } from "../src/index.js";

function createMockKv(seed: Record<string, unknown> = {}): NotesKV {
  const store = new Map<string, string>(
    Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]),
  );
  return {
    async get<T = unknown>(key: string, type?: "json") {
      const value = store.get(key);
      if (value === undefined) return null;
      if (type === "json") return JSON.parse(value) as T;
      return value as T;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
  } as NotesKV;
}

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

async function callTool(server: ReturnType<typeof createServer>, name: string, args: Record<string, unknown>) {
  const tool = (server as unknown as { _registeredTools: Record<string, { handler: (input: Record<string, unknown>) => Promise<ToolResult> }> })._registeredTools[name];
  if (!tool) throw new Error(`Tool not found: ${name}`);
  return tool.handler(args);
}

describe("Step 02 notes server", () => {
  it("registers the four note tools", () => {
    const server = createServer({ NOTES: createMockKv() });
    const tools = Object.keys((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools).sort();
    expect(tools).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);
  });

  it("creates, lists, gets, and deletes a note", async () => {
    const server = createServer({ NOTES: createMockKv() });

    const created = await callTool(server, "create_note", {
      title: "Meeting",
      content: "Called Ali about pricing",
      tag: "work",
    });
    expect(created.isError).toBeFalsy();
    expect(created.structuredContent?.created).toBe(true);
    const note = (created.structuredContent?.note as { id: string; title: string; tag: string });
    expect(note.title).toBe("Meeting");
    expect(note.tag).toBe("work");
    expect(note.id).toBeTruthy();

    const listed = await callTool(server, "list_notes", {});
    expect(listed.structuredContent?.count).toBe(1);

    const got = await callTool(server, "get_note", { id: note.id });
    expect(got.isError).toBeFalsy();
    expect((got.structuredContent?.note as { content: string }).content).toContain("Ali");

    const deleted = await callTool(server, "delete_note", { id: note.id });
    expect(deleted.structuredContent?.deleted).toBe(true);

    const listedAfter = await callTool(server, "list_notes", {});
    expect(listedAfter.structuredContent?.count).toBe(0);
  });

  it("returns recoverable not-found errors", async () => {
    const server = createServer({ NOTES: createMockKv() });
    const got = await callTool(server, "get_note", { id: "missing" });
    expect(got.isError).toBe(true);
    expect(got.structuredContent?.error).toBe("note_not_found");
    expect(got.content[0].text).toContain("list_notes");

    const deleted = await callTool(server, "delete_note", { id: "missing" });
    expect(deleted.isError).toBe(true);
    expect(deleted.content[0].text).toContain("list_notes");
  });

  it("filters by tag and respects limit", async () => {
    const env = { NOTES: createMockKv() };
    const server = createServer(env);
    await callTool(server, "create_note", { title: "A", content: "one", tag: "work" });
    await callTool(server, "create_note", { title: "B", content: "two", tag: "personal" });
    await callTool(server, "create_note", { title: "C", content: "three", tag: "work" });

    const workOnly = await callTool(server, "list_notes", { tag: "work" });
    expect(workOnly.structuredContent?.count).toBe(2);

    const limited = await callTool(server, "list_notes", { limit: 1 });
    expect(limited.structuredContent?.count).toBe(1);
  });
});

