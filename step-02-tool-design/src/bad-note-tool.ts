import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Deliberately bad tool design for comparison.
// Problems: vague name, no description of when to use it, loose schema, no annotations,
// no structured output, and unhelpful errors.
export function registerBadNoteTool(server: McpServer, notes: Map<string, string>) {
  server.registerTool(
    "do_note",
    {
      description: "Handles notes.",
      inputSchema: z.object({
        action: z.string().optional(),
        id: z.string().optional(),
        text: z.string().optional(),
      }),
    },
    async ({ action, id, text }) => {
      if (action === "get") {
        const value = id ? notes.get(id) : undefined;
        if (!value) throw new Error("bad");
        return { content: [{ type: "text", text: value }] };
      }
      if (action === "make") {
        const noteId = String(notes.size + 1);
        notes.set(noteId, text ?? "");
        return { content: [{ type: "text", text: "ok" }] };
      }
      return { content: [{ type: "text", text: "nope" }] };
    },
  );
}
