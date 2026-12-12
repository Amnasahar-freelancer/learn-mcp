import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { AsyncLocalStorage } from "node:async_hooks";

export interface NotesKV {
  get<T = unknown>(key: string, type: "json"): Promise<T | null>;
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

type Env = {
  NOTES: NotesKV;
};

type Note = {
  id: string;
  title: string;
  content: string;
  tag: "work" | "personal" | "ideas";
  createdAt: string;
  updatedAt: string;
};

const NOTE_INDEX_KEY = "notes:index";
const MAX_TITLE_LENGTH = 80;
const MAX_CONTENT_LENGTH = 4000;
const NOTE_URI_PREFIX = "note://";

const noteTagSchema = z
  .enum(["work", "personal", "ideas"])
  .describe("The category for the note. Use one of: work, personal, ideas.");

const noteIdSchema = z
  .string()
  .trim()
  .min(1, "Note ID cannot be empty.")
  .max(100, "Note ID must not exceed 100 characters.")
  .describe("The exact note ID returned by list_notes or create_note.");

function asTextResult(text: string, structuredContent: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent,
  };
}

function asErrorResult(text: string, structuredContent: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent,
    isError: true,
  };
}

function noteKey(id: string): string {
  return `note:${id}`;
}

function noteUri(id: string): string {
  return `${NOTE_URI_PREFIX}${id}`;
}

function noteIdFromUri(uri: string): string | null {
  if (!uri.startsWith(NOTE_URI_PREFIX)) return null;
  const id = uri.slice(NOTE_URI_PREFIX.length).trim();
  return id ? id : null;
}

function makeId(): string {
  return crypto.randomUUID();
}

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeTitle(title: string): string {
  return title.trim();
}

function normalizeContent(content: string): string {
  return content.trim();
}

async function readIndex(env: Env): Promise<string[]> {
  const ids = await env.NOTES.get<string[]>(NOTE_INDEX_KEY, "json");
  if (!Array.isArray(ids)) {
    return [];
  }
  return ids.filter((id): id is string => typeof id === "string");
}

async function writeIndex(env: Env, ids: string[]): Promise<void> {
  await env.NOTES.put(NOTE_INDEX_KEY, JSON.stringify(ids));
}

async function readNote(env: Env, id: string): Promise<Note | null> {
  return await env.NOTES.get<Note>(noteKey(id), "json");
}

async function writeNote(env: Env, note: Note): Promise<void> {
  await env.NOTES.put(noteKey(note.id), JSON.stringify(note));
}

async function listAllNotes(env: Env): Promise<Note[]> {
  const ids = await readIndex(env);
  const notes: Note[] = [];
  for (const id of ids) {
    const note = await readNote(env, id);
    if (note) notes.push(note);
  }
  return notes.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function deleteNoteFromStore(env: Env, id: string): Promise<boolean> {
  const existing = await readNote(env, id);
  if (!existing) {
    return false;
  }
  const ids = await readIndex(env);
  const nextIds = ids.filter((entry) => entry !== id);
  await env.NOTES.delete(noteKey(id));
  await writeIndex(env, nextIds);
  return true;
}

function toNoteSummary(note: Note) {
  return {
    id: note.id,
    title: note.title,
    tag: note.tag,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    uri: noteUri(note.id),
  };
}

function formatNoteLine(note: Note): string {
  return `- ${note.title} [${note.tag}] (id: ${note.id}, updated: ${note.updatedAt})`;
}

// Called after a note is created or deleted. In the Worker it publishes
// notifications/resources/list_changed on the handler's subscriptions/listen bus;
// unit tests can leave it out.
type NotifyResourcesChanged = () => void;

export function createServer(env: Env, notifyResourcesChanged: NotifyResourcesChanged = () => {}) {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "1.0.0",
  });

  server.registerTool(
    "list_notes",
    {
      description:
        "Use this when the user wants to browse, review, or find saved notes. Returns note summaries (id, title, tag, timestamps, uri), newest first. Use get_note for full content or read the note://{id} resource. Optionally filter by tag.",
      inputSchema: z.object({
        tag: noteTagSchema
          .optional()
          .describe("Optional tag filter. Only notes with this tag are returned."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Maximum number of notes to return. Defaults to 20."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ tag, limit }) => {
      const max = limit ?? 20;
      const notes = await listAllNotes(env);
      const filtered = (tag ? notes.filter((note) => note.tag === tag) : notes).slice(0, max);
      const summaries = filtered.map(toNoteSummary);
      if (summaries.length === 0) {
        const scope = tag ? ` with tag "${tag}"` : "";
        return asTextResult(
          `No notes found${scope}. Use create_note to add one, or remove the tag filter.`,
          { notes: [], count: 0, tag: tag ?? null },
        );
      }

      const lines = filtered.map(formatNoteLine).join("\n");
      const scope = tag ? ` (tag: ${tag})` : "";
      return asTextResult(
        `Found ${summaries.length} note${summaries.length === 1 ? "" : "s"}${scope}.\n${lines}`,
        { notes: summaries, count: summaries.length, tag: tag ?? null },
      );
    },
  );

  server.registerTool(
    "get_note",
    {
      description:
        "Use this when the user wants the full content of one specific note. Requires the exact note ID from list_notes or create_note. Notes are also available as resources at note://{id}.",
      inputSchema: z.object({
        id: noteIdSchema,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const note = await readNote(env, id);
      if (!note) {
        return asErrorResult(
          `Note not found for id "${id}". Use list_notes to see available note IDs, then try again with an existing ID.`,
          { error: "note_not_found", id, nextAction: "Call list_notes to find a valid note ID." },
        );
      }
      return asTextResult(`Note "${note.title}" [${note.tag}] (id: ${note.id})\n\n${note.content}`, { note: { ...note, uri: noteUri(note.id) } });
    },
  );

  server.registerTool(
    "create_note",
    {
      description:
        "Use this when the user wants to save a new note. Creates a note with a title, content, and tag, then returns the saved note including its new ID and resource URI.",
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1, "Title cannot be empty.")
          .max(MAX_TITLE_LENGTH, `Title must not exceed ${MAX_TITLE_LENGTH} characters.`)
          .describe("A short title for the note."),
        content: z
          .string()
          .trim()
          .min(1, "Content cannot be empty.")
          .max(MAX_CONTENT_LENGTH, `Content must not exceed ${MAX_CONTENT_LENGTH} characters.`)
          .describe("The full note text to save."),
        tag: noteTagSchema.describe("The category for the note."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, content, tag }) => {
      const cleanTitle = normalizeTitle(title);
      const cleanContent = normalizeContent(content);
      if (!cleanTitle || !cleanContent) {
        return asErrorResult(
          "Could not create note: title and content must contain non-whitespace text. Provide both values and try again.",
          { error: "invalid_input", nextAction: "Provide a non-empty title and content." },
        );
      }

      const timestamp = nowIso();
      const note: Note = {
        id: makeId(),
        title: cleanTitle,
        content: cleanContent,
        tag,
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      const ids = await readIndex(env);
      await writeNote(env, note);
      await writeIndex(env, [note.id, ...ids.filter((existingId) => existingId !== note.id)]);

      // Tell clients with an open subscriptions/listen stream that the resource list changed.
      notifyResourcesChanged();

      return asTextResult(`Created note "${note.title}" [${note.tag}] (id: ${note.id}, uri: ${noteUri(note.id)}).`, { note: { ...note, uri: noteUri(note.id) }, created: true });
    },
  );

  server.registerTool(
    "delete_note",
    {
      description:
        "Use this when the user explicitly asks to delete a specific note. Permanently removes the note by ID. This cannot be undone, so only call it when the user clearly intended deletion.",
      inputSchema: z.object({
        id: noteIdSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const existing = await readNote(env, id);
      if (!existing) {
        return asErrorResult(
          `Cannot delete note "${id}" because it was not found. Use list_notes to see available note IDs.`,
          { error: "note_not_found", id, deleted: false, nextAction: "Call list_notes to find a valid note ID." },
        );
      }

      await deleteNoteFromStore(env, id);
      notifyResourcesChanged();
      return asTextResult(
        `Deleted note "${existing.title}" (id: ${existing.id}). This action cannot be undone.`,
        { deleted: true, id: existing.id, note: toNoteSummary(existing) },
      );
    },
  );

  // Resource: each note is exposed as note://{id}
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const notes = await listAllNotes(env);
        return {
          resources: notes.map((note) => ({
            uri: noteUri(note.id),
            name: note.title,
            description: `Note (${note.tag}), updated ${note.updatedAt}`,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      description: "A saved note. Read a note's full text by its note://{id} URI.",
      mimeType: "text/plain",
    },
    async (uri) => {
      // A missing note is "resource not found": the SDK sends it as -32602 with
      // data { uri }, as the 2026-07-28 spec requires, not as an internal error.
      const id = noteIdFromUri(uri.toString());
      if (!id) {
        throw new ResourceNotFoundError(uri.toString(), `Invalid note URI: ${uri.toString()}. Expected note://{id}.`);
      }
      const note = await readNote(env, id);
      if (!note) {
        throw new ResourceNotFoundError(uri.toString(), `Note not found for URI ${uri.toString()}. Use list_notes to find valid IDs.`);
      }
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: "text/plain",
            text: `Title: ${note.title}\nTag: ${note.tag}\nUpdated: ${note.updatedAt}\n\n${note.content}`,
          },
        ],
      };
    },
  );

  // Prompt: summarize_notes (optional tag argument)
  server.registerPrompt(
    "summarize_notes",
    {
      description: "Summarize saved notes. Optionally limit the summary to one tag.",
      argsSchema: z.object({
        tag: noteTagSchema.optional().describe("Optional tag to summarize: work, personal, or ideas."),
      }),
    },
    async ({ tag }) => {
      const scope = tag ? ` with tag "${tag}"` : "";
      return {
        description: `Summarize notes${scope}`,
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text:
                `Please summarize my saved notes${scope}. ` +
                `Use the list_notes tool${tag ? ` with tag "${tag}"` : ""} to find relevant notes, then read note details with get_note or the note://{id} resources. ` +
                `Return a short, clear summary grouped by theme, and mention which notes you used.`,
            },
          },
        ],
      };
    },
  );

  return server;
}

// The env of the request being served. AsyncLocalStorage keeps one value per
// request, even across awaits, so concurrent requests never see each other's
// bindings. (A plain module variable is not safe: the handler awaits before it
// calls the factory, so a second request could overwrite it in between.)
const requestEnv = new AsyncLocalStorage<Env>();

// One handler per Worker isolate, not per request. Its subscriptions/listen bus
// lives as long as the handler, so a note created in one request can notify a
// listen stream opened by an earlier request in the same isolate.
// No note data is kept in memory: notes stay in KV.
let mcpHandler: StatelessMcpHandler | undefined;

export function getMcpHandler(): StatelessMcpHandler {
  if (!mcpHandler) {
    const handler: StatelessMcpHandler = createMcpHandler(
      () => {
        const env = requestEnv.getStore();
        if (!env) throw new Error("MCP request served outside requestEnv.run()");
        return createServer(env, () => handler.notify.resourcesChanged());
      },
      { route: "/mcp" },
    );
    mcpHandler = handler;
  }
  return mcpHandler;
}

export default {
  async fetch(request: Request, env: Env, _ctx: unknown): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/") {
      return new Response("learn-mcp step-03 notes server. MCP endpoint: /mcp", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return requestEnv.run(env, () => getMcpHandler()(request, env, _ctx as never));
  },
};
