// MCP Apps (book chapter 20): the nine screens this server can show in the
// chat. Each is a ui:// resource holding one self-contained HTML page, built
// from widgets/src by scripts/build-widgets.mjs. A tool points at its screen
// with _meta.ui.resourceUri (see index.ts); the host fetches the page,
// renders it in a sandboxed iframe and passes it the tool's result.
//
// Only the standard @modelcontextprotocol/ext-apps APIs are used, nothing
// Claude- or ChatGPT-specific, so the same screens work in both. The pages
// load nothing from the network, so they declare no CSP domains: the host's
// default (block everything) applies.
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_HTML } from "./widgets/html.generated.js";

export const ORDERS_TABLE_URI = "ui://orders-table";
export const SALES_CHART_URI = "ui://sales-chart";
export const ORDER_FORM_URI = "ui://order-form";
/** Step 14: a sales report's progress, then its summary. */
export const TASK_STATUS_URI = "ui://task-status";
/** Step 19: the intent-driven sales dashboard. */
export const DASHBOARD_URI = "ui://dashboard";
/** Step 20: the company's plan and usage. */
export const PLAN_URI = "ui://plan";
/** Step 21: Stockroom Inventory's screens (its KPI dashboard reuses ui://dashboard). */
export const STOCK_TABLE_URI = "ui://stock-table";
export const REORDER_FORM_URI = "ui://reorder-form";
export const PO_CARD_URI = "ui://po-card";

const WIDGETS = [
  {
    uri: ORDERS_TABLE_URI,
    name: "Orders table",
    description: "A table of the signed-in company's orders, shown with list_orders results.",
    html: WIDGET_HTML["orders-table"],
  },
  {
    uri: SALES_CHART_URI,
    name: "Sales chart",
    description: "A bar chart of the signed-in company's revenue by month, product or customer, shown with get_sales_summary results.",
    html: WIDGET_HTML["sales-chart"],
  },
  {
    uri: ORDER_FORM_URI,
    name: "Order form",
    description: "A form for recording a new order for the signed-in company, shown with open_order_form results.",
    html: WIDGET_HTML["order-form"],
  },
  {
    uri: TASK_STATUS_URI,
    name: "Sales report status",
    description: "A sales report's progress while it runs, then its totals, best month and top products and customers, shown with the report tools' results.",
    html: WIDGET_HTML["task-status"],
  },
  {
    uri: DASHBOARD_URI,
    name: "Sales dashboard",
    description: "A dashboard composed for the user's question: headline figures, then up to four charts and tables chosen by the model, shown with show_dashboard results.",
    html: WIDGET_HTML["dashboard"],
  },
  {
    uri: PLAN_URI,
    name: "Plan and usage",
    description: "The company's plan and this month's usage against its limit, shown with get_my_plan results. It has no checkout in it.",
    html: WIDGET_HTML["plan"],
  },
  {
    uri: STOCK_TABLE_URI,
    name: "Stock table",
    description: "The signed-in company's stock: on hand, reorder point, supplier and status, lowest first, shown with list_stock results.",
    html: WIDGET_HTML["stock-table"],
  },
  {
    uri: REORDER_FORM_URI,
    name: "Reorder form",
    description: "Low and out-of-stock products grouped by supplier with suggested quantities; submitting creates a draft purchase order. Shown with open_reorder_form results.",
    html: WIDGET_HTML["reorder-form"],
  },
  {
    uri: PO_CARD_URI,
    name: "Purchase order card",
    description: "One purchase order: supplier, status, lines and total, with an Approve button for drafts. Shown with the purchase order tools' results.",
    html: WIDGET_HTML["po-card"],
  },
] as const;

/**
 * The pages are the same for every company: they hold no data. A page gets
 * its data only from the tool result the host passes to it, or by calling a
 * tool through the host, which checks the caller's company again.
 */
export function registerWidgets(server: McpServer): void {
  for (const w of WIDGETS) {
    registerAppResource(server, w.name, w.uri, { description: w.description }, async () => ({
      contents: [{ uri: w.uri, mimeType: RESOURCE_MIME_TYPE, text: w.html }],
    }));
  }
}
