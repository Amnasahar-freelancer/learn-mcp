# Cross-client test plan

Run the same list against the production `/mcp` in **claude.ai or Claude Desktop** and in
**ChatGPT** (custom MCP server). Record pass/fail and the screenshot file.

| # | Say this | Expect | Claude | ChatGPT |
| --- | --- | --- | --- | --- |
| 1 | "Show my five most recent orders." | `list_orders`, a table widget, only this company's rows | | |
| 2 | "What was my revenue last month?" | `answer_business_question`, a number and a short answer | | |
| 3 | "Describe my schema." | `describe_schema`, table and column list | | |
| 4 | "Place an order for C-100 with 3 of W-1." | `create_order`, confirmation, order id | | |
| 5 | "Add two P-9 to my draft." | `add_to_draft`, per-user draft | | |
| 6 | "Submit my draft." | `submit_draft`, one order | | |
| 7 | "Start the 2025 sales report." | `start_sales_report`, a run id | | |
| 8 | "Check my report." | `get_report_status`, status | | |
| 9 | "Import this CSV: item,sku,qty" | `bulk_import_orders`, an import id | | |
| 10 | "How is the import?" | `get_import_status`, progress | | |
| 11 | "Any new orders?" | `list_recent_events` | | |
| 12 | Ask one question with another company's order id | "not found"; never that company's data | | |

## Isolation checks (must pass in both clients)
- A user in company A cannot read or write company B's order, report, task or import.
- Removing a member mid-import stops their queued work.
- A confirmation token from company A is refused in company B.

Screenshots: save as `claude.png` and `chatgpt.png` (crop anything private).
