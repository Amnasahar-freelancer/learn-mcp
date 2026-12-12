import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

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
  };
}

function formatNoteLine(note: Note): string {
  return `- ${note.title} [${note.tag}] (id: ${note.id}, updated: ${note.updatedAt})`;
}

export function createServer(env: Env) {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "1.0.0",
  });

  server.registerTool(
    "list_notes",
    {
      description:
        "Use this when the user wants to browse, review, or find saved notes. Returns note summaries (id, title, tag, timestamps), newest first. Use get_note to fetch full content. Optionally filter by tag.",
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
      const ids = await readIndex(env);
      const notes: Note[] = [];
      for (const id of ids) {
        const note = await readNote(env, id);
        if (note) notes.push(note);
      }

      const filtered = (tag ? notes.filter((note) => note.tag === tag) : notes)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, max);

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
        "Use this when the user wants the full content of one specific note. Requires the exact note ID from list_notes or create_note.",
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

      return asTextResult(`Note "${note.title}" [${note.tag}] (id: ${note.id})\n\n${note.content}`, { note });
    },
  );

  server.registerTool(
    "create_note",
    {
      description:
        "Use this when the user wants to save a new note. Creates a note with a title, content, and tag, then returns the saved note including its new ID.",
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

      return asTextResult(`Created note "${note.title}" [${note.tag}] (id: ${note.id}).`, { note, created: true });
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
      return asTextResult(
        `Deleted note "${existing.title}" (id: ${existing.id}). This action cannot be undone.`,
        { deleted: true, id: existing.id, note: toNoteSummary(existing) },
      );
    },
  );

  return server;
}

export default {
  async fetch(request: Request, env: Env, _ctx: unknown): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/") {
      return new Response("learn-mcp step-02 notes server. MCP endpoint: /mcp", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    const handler = createMcpHandler(() => createServer(env), { route: "/mcp" });
    return handler(request, env, _ctx as never);
  },
};


