// Integration tests: send real MCP JSON-RPC requests over Streamable HTTP to the
// Worker's /mcp endpoint, the way a client does, instead of calling handler
// functions directly. No network and no extra packages: each request goes
// straight into the Worker's fetch handler, and only declared dependencies
// (vitest and @modelcontextprotocol/server) are imported.
import { describe, expect, it } from "vitest";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import worker, { type NotesKV } from "../src/index.js";

const MODERN = "2026-07-28"; // the protocol revision this bootcamp follows
const LEGACY = "2025-06-18"; // an older revision some clients still use

function createMockKv(): NotesKV {
  const store = new Map<string, string>();
  return {
    async get<T = unknown>(key: string, type?: "json") {
      const value = store.get(key);
      if (value === undefined) return null;
      return (type === "json" ? JSON.parse(value) : value) as T;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
  } as NotesKV;
}

type Env = { NOTES: NotesKV };
type JsonRpcMessage = {
  jsonrpc: "2.0";
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, any>;
  error?: { code: number; message: string; data?: unknown };
};

const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} };
let nextId = 1;

// Builds one POST /mcp request. Modern requests carry the per-request _meta
// envelope that replaced the initialize handshake in 2026-07-28.
function mcpRequest(method: string, params: Record<string, unknown> = {}, version = MODERN): Request {
  const meta =
    version === MODERN
      ? {
          [PROTOCOL_VERSION_META_KEY]: MODERN,
          [CLIENT_CAPABILITIES_META_KEY]: {},
          [CLIENT_INFO_META_KEY]: { name: "step-03-test", version: "1.0.0" },
        }
      : undefined;
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A real network fetch adds Host, and the handler checks it.
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": version,
      // 2026-07-28 repeats the method, and for tools/call, prompts/get and
      // resources/read the tool or prompt name or resource URI, in headers;
      // the server checks they match the body.
      ...(version === MODERN ? { "mcp-method": method } : {}),
      ...(version === MODERN && (params.name ?? params.uri) ? { "mcp-name": String(params.name ?? params.uri) } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: meta ? { ...params, _meta: meta } : params,
    }),
  });
}

// Reads every JSON-RPC message from a response, whether it is plain JSON or an
// SSE stream ("data: {...}" lines).
async function readMessages(response: Response): Promise<JsonRpcMessage[]> {
  const body = await response.text();
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    return body
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5)) as JsonRpcMessage);
  }
  return [JSON.parse(body) as JsonRpcMessage];
}

// Sends one request and returns its JSON-RPC response (result or error).
async function rpc(env: Env, method: string, params: Record<string, unknown> = {}, version = MODERN) {
  const request = mcpRequest(method, params, version);
  const response = await worker.fetch(request, env, ctx);
  const messages = await readMessages(response);
  const reply = messages.find((m) => m.id !== undefined && (m.result !== undefined || m.error !== undefined));
  if (!reply) throw new Error(`No JSON-RPC response for ${method} (HTTP ${response.status})`);
  return reply;
}

async function callTool(env: Env, name: string, args: Record<string, unknown>) {
  const reply = await rpc(env, "tools/call", { name, arguments: args });
  return reply.result as { content: Array<{ text: string }>; structuredContent?: Record<string, any>; isError?: boolean };
}

describe("Step 03 over MCP (Streamable HTTP, JSON-RPC)", () => {
  it("lists the tools, the note template and the prompt", async () => {
    const env = { NOTES: createMockKv() };
    const tools = await rpc(env, "tools/list");
    expect(tools.result!.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_notes",
    ]);
    const templates = await rpc(env, "resources/templates/list");
    expect(templates.result!.resourceTemplates.map((t: { uriTemplate: string }) => t.uriTemplate)).toEqual(["note://{id}"]);
    const prompts = await rpc(env, "prompts/list");
    expect(prompts.result!.prompts).toEqual([
      expect.objectContaining({
        name: "summarize_notes",
        arguments: [expect.objectContaining({ name: "tag", required: false })],
      }),
    ]);
  });

  it("still serves a 2025-era client (initialize handshake)", async () => {
    const env = { NOTES: createMockKv() };
    const init = await rpc(
      env,
      "initialize",
      { protocolVersion: LEGACY, capabilities: {}, clientInfo: { name: "step-03-test", version: "1.0.0" } },
      LEGACY,
    );
    expect(init.result!.capabilities.resources).toEqual(expect.objectContaining({ listChanged: true }));
    const tools = await rpc(env, "tools/list", {}, LEGACY);
    expect(tools.result!.tools).toHaveLength(4);
  });

  it("creates a note, lists it as a resource and reads it back", async () => {
    const env = { NOTES: createMockKv() };
    const created = await callTool(env, "create_note", { title: "Plan", content: "Ship step 03", tag: "work" });
    expect(created.isError).toBeFalsy();
    const note = created.structuredContent!.note as { id: string; uri: string };

    const listed = await rpc(env, "resources/list");
    expect(listed.result!.resources).toEqual([
      expect.objectContaining({ uri: note.uri, name: "Plan", mimeType: "text/plain" }),
    ]);

    const read = await rpc(env, "resources/read", { uri: note.uri });
    expect(read.result!.contents[0]).toMatchObject({ uri: note.uri, mimeType: "text/plain" });
    expect(read.result!.contents[0].text).toContain("Ship step 03");
  });

  it("returns resource-not-found (-32602 with data.uri) for a missing note", async () => {
    const env = { NOTES: createMockKv() };
    const reply = await rpc(env, "resources/read", { uri: "note://does-not-exist" });
    expect(reply.error).toMatchObject({ code: -32602, data: { uri: "note://does-not-exist" } });
  });

  it("returns the summarize_notes prompt with and without a tag, and rejects a bad tag", async () => {
    const env = { NOTES: createMockKv() };
    const withTag = await rpc(env, "prompts/get", { name: "summarize_notes", arguments: { tag: "work" } });
    expect(withTag.result!.messages[0].content.text).toContain('list_notes tool with tag "work"');
    const noTag = await rpc(env, "prompts/get", { name: "summarize_notes" });
    expect(noTag.result!.messages[0].content.text).toContain("Please summarize my saved notes.");
    const badTag = await rpc(env, "prompts/get", { name: "summarize_notes", arguments: { tag: "bogus" } });
    expect(badTag.error?.code).toBe(-32602);
  });

  it("rejects invalid tool input and reports a missing note as a tool error", async () => {
    const env = { NOTES: createMockKv() };
    const empty = await callTool(env, "create_note", { title: "", content: "x", tag: "work" });
    expect(empty.isError).toBe(true);
    const missing = await callTool(env, "get_note", { id: "nope" });
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent!.error).toBe("note_not_found");
  });

  it("keeps concurrent requests on their own bindings (no cross-request KV mix-up)", async () => {
    // Two requests in flight at once, each with its own KV. Each note must land
    // in the KV of the request that created it.
    const envA = { NOTES: createMockKv() };
    const envB = { NOTES: createMockKv() };
    await Promise.all([
      callTool(envA, "create_note", { title: "for-A", content: "x", tag: "work" }),
      callTool(envB, "create_note", { title: "for-B", content: "x", tag: "work" }),
    ]);
    const titles = async (env: Env) =>
      (await callTool(env, "list_notes", {})).structuredContent!.notes.map((n: { title: string }) => n.title);
    expect(await titles(envA)).toEqual(["for-A"]);
    expect(await titles(envB)).toEqual(["for-B"]);
  });

  it("sends notifications/resources/list_changed on an open subscriptions/listen stream when a note is created and deleted", async () => {
    const env = { NOTES: createMockKv() };

    // 1. Open the listen stream. It stays open, so read it as it arrives.
    const listen = await worker.fetch(
      mcpRequest("subscriptions/listen", { notifications: { resourcesListChanged: true } }),
      env,
      ctx,
    );
    expect(listen.status).toBe(200);
    expect(listen.headers.get("content-type")).toContain("text/event-stream");
    const reader = listen.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffered = "";
    // One read at a time: a read left pending by a timeout is reused next time,
    // so no chunk is lost and no extra read is started on the stream.
    let pendingRead: Promise<ReadableStreamReadResult<string>> | undefined;

    // Waits for the next SSE message with the given method, or fails after 2 seconds.
    async function nextMessage(method: string): Promise<JsonRpcMessage> {
      const deadline = Date.now() + 2000;
      while (true) {
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const message = JSON.parse(line.slice(5)) as JsonRpcMessage;
          if (message.method === method) return message;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`No ${method} message on the listen stream within 2 seconds`);
        pendingRead ??= reader.read();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), remaining);
        });
        const chunk = await Promise.race([pendingRead, timedOut]);
        clearTimeout(timer);
        if (chunk === "timeout") continue; // the loop's deadline check throws
        pendingRead = undefined;
        if (chunk.done) throw new Error(`Listen stream closed before ${method} arrived`);
        buffered += chunk.value;
      }
    }

    // try/finally: the stream is cancelled even if an assertion fails, so the
    // subscription never outlives this test.
    try {
      const ack = await nextMessage("notifications/subscriptions/acknowledged");
      expect(ack.params?.notifications).toEqual(expect.objectContaining({ resourcesListChanged: true }));

      // 2. Separate requests create and delete a note; each must reach the open stream.
      const created = await callTool(env, "create_note", { title: "Notify", content: "list changed", tag: "ideas" });
      await nextMessage("notifications/resources/list_changed");

      await callTool(env, "delete_note", { id: created.structuredContent!.note.id });
      await nextMessage("notifications/resources/list_changed");
    } finally {
      await reader.cancel().catch(() => {});
    }
  });
});
