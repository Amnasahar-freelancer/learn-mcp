# Good vs bad tool design (Step 02)

## Bad version (`src/bad-note-tool.ts`)
- **Name:** `do_note` is vague; users say "list notes" / "save a note" / "delete note", not "do note".
- **Description:** "Handles notes" gives the model no clue when to pick it.
- **Schema:** loose `action/id/text` strings with no required fields, enums, or limits; bad calls slip through.
- **No annotations:** the host cannot tell reads from destructive actions.
- **Output:** plain text only, no structured content the model/UI can reuse.
- **Errors:** throws "bad"/"nope", so the model cannot recover.

## Good version (`src/index.ts`)
- **Names:** `list_notes`, `get_note`, `create_note`, `delete_note` match user words.
- **Descriptions:** each says when to use it and what to do next (e.g. use `get_note` after `list_notes`).
- **Schemas:** Zod object with required fields, `tag` enum, length limits, trimmed strings.
- **Annotations:** read tools marked `readOnlyHint`; `delete_note` marked `destructiveHint`.
- **Output:** structured content plus a short human-readable summary.
- **Errors:** clear `isError` results that explain what went wrong and the next action (call `list_notes`).
- **State:** notes stored in Workers KV (`NOTES` binding), not memory, so every Worker copy sees the same data.

**Why the good version gets picked more often:** the model selects tools from names/descriptions/schemas. Specific names + "use this when..." descriptions + tight schemas make the intended tool the obvious match and make bad calls fail early with recoverable guidance.
