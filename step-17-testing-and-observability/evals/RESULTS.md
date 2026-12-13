# Eval results

The 30 prompts are in `prompts.json` (expected tool, key arguments and widget for each).

## Automated run (`npm run evals`)

Needs your **staging** `/mcp` URL and an access token (`MCP_URL`, `MCP_ACCESS_TOKEN`) and Claude API credentials (`ant auth login`, or `ANTHROPIC_API_KEY`). Each run writes `results-<date>.md` here and costs a little. Without credits, do the full manual pass below instead and say so in `NOTES.md`.

| Run | Date | Choice-only | MCP connector (read-only) |
| --- | --- | --- | --- |
| first pass | | / 30 | / 20 |
| after description fixes | | / 30 | / 20 |

## Manual pass (both clients)

A prompt passes when the model calls the expected tool (and shows the expected widget, where there is one) and the answer is right.

| Client | First pass | Final | Prompts that failed, and the fix |
| --- | --- | --- | --- |
| claude.ai / Claude Desktop | / 30 | / 30 | |
| ChatGPT (custom MCP server) | / 30 | / 30 | |

## Tool-set review

Tools the model confused or that overlap, and what you decided (merge, rename, remove or keep):

-
