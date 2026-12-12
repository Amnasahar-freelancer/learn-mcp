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

describe("Step 03 notes server (tools + resources + prompt)", () => {
  it("registers tools, resource template, and prompt", () => {
    const server = createServer({ NOTES: createMockKv() }) as unknown as {
      _registeredTools: Record<string, unknown>;
      _registeredResourceTemplates: Record<string, unknown>;
      _registeredPrompts: Record<string, unknown>;
    };
    expect(Object.keys(server._registeredTools).sort()).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);
    expect(Object.keys(server._registeredResourceTemplates)).toEqual(["note"]);
    expect(Object.keys(server._registeredPrompts)).toEqual(["summarize_notes"]);
  });

  it("creates a note and exposes it as a resource", async () => {
    const env = { NOTES: createMockKv() };
    const server = createServer(env);
    const created = await callTool(server, "create_note", { title: "Plan", content: "Ship step 03", tag: "work" });
    const note = created.structuredContent?.note as { id: string; uri: string };
    expect(note.uri).toBe(`note://${note.id}`);

    // verify the resource template list callback
    const s = server as unknown as { _registeredResourceTemplates: { note: { resourceTemplate: { listCallback: () => Promise<{ resources: Array<{ uri: string; name: string }> }> } } } };
    const listed = await s._registeredResourceTemplates.note.resourceTemplate.listCallback();
    expect(listed.resources[0].uri).toBe(`note://${note.id}`);
    expect(listed.resources[0].name).toBe("Plan");
  });

  it("reads a note resource by uri", async () => {
    const env = { NOTES: createMockKv() };
    const server = createServer(env);
    const created = await callTool(server, "create_note", { title: "Idea", content: "Use resources", tag: "ideas" });
    const note = created.structuredContent?.note as { id: string };

    const s = server as unknown as { _registeredResourceTemplates: { note: { readCallback: (uri: URL) => Promise<{ contents: Array<{ text: string; uri: string }> }> } } };
    const read = await s._registeredResourceTemplates.note.readCallback(new URL(`note://${note.id}`));
    expect(read.contents[0].uri).toBe(`note://${note.id}`);
    expect(read.contents[0].text).toContain("Use resources");
  });

  it("summarize_notes prompt includes tag and tool/resource guidance", async () => {
    const server = createServer({ NOTES: createMockKv() }) as unknown as { _registeredPrompts: { summarize_notes: { handler: (args: { tag?: string }) => Promise<{ messages: Array<{ content: { text: string } }> }> } } };
    const result = await server._registeredPrompts.summarize_notes.handler({ tag: "work" });
    const text = result.messages[0].content.text;
    expect(text).toContain('tag "work"');
    expect(text).toContain("list_notes");
    expect(text).toContain("note://{id}");
  });
});

