# NOTES

Live `/mcp` URL: https://learn-mcp-step-03.amnasahar-best.workers.dev/mcp

## Tool, resource, or prompt

| Feature | Primitive | Why |
|---|---|---|
| `list_notes`, `get_note`, `create_note`, `delete_note` | Tools | The model needs to take actions and fetch specific data with inputs. The model picks tools. |
| `note://{id}` (resource template) | Resource | Notes are read-only context/data the user or app can attach. The app/user chooses resources. |
| `summarize_notes` | Prompt | A reusable, user-picked message template that starts a summarization workflow with optional `tag`. The user picks prompts. |

Nothing needs to move: notes are both actionable (tools) and attachable context (resources), and summarizing is a user-triggered template (prompt).

## Why MCP prompts are rarely used today (and skills over MCP)

MCP prompts are still in the spec and not deprecated, but they are rarely used in practice. Prompts require a person to manually pick a template, and clients surface them inconsistently. A **skill served over MCP** (Step 10) is different: the model loads a skill when it is relevant (model-driven, like knowing when to use a procedure), the skill can bundle richer instructions/resources/scripts, and the same skill works across clients without the user hunting through a prompt menu. Prompts are fine for a small explicit starter template like `summarize_notes`; reusable procedures belong in skills.

## Practice

Practice: 1 D, 2 A, 3 B, 4 C, 5 D, 6 A, 7 B, 8 C, 9 D, 10 B

## Reflection

I learned how to expose notes as addressable resources using the `note://{id}` template and how MCP prompts differ from tools — resources are chosen by the app or user to attach, while prompts are picked by the person to start a task. I also learned how list-changed notifications let clients know when notes are added or deleted, though only clients with an open subscriptions/listen stream see them.

The hardest part was keeping straight who controls what: the model chooses tools, the app/user chooses resources, and the person chooses prompts. It's easy to blur those boundaries when writing descriptions, and I had to be careful not to write tool-style descriptions for resources or prompts.

Next I want to learn how auth works in Step 04 — how Bearer tokens and OAuth protect MCP tools, and how to keep each company's notes separate when multiple users sign in.
