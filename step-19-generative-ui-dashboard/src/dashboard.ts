// Step 19: the intent-driven sales dashboard (generative UI).
//
// The model reads the user's intent ("how are we doing this quarter?", "who
// buys the most, and where?") and composes ONE screen from approved parts:
// it picks up to four panels from a fixed list, and optionally a date range.
// The server, not the model, fetches and totals the data for each panel, in
// one READ ONLY transaction as the caller's company, and returns only what the
// screen draws (a few rows per panel, never every order). The ui://dashboard
// widget lays the panels out with the small widget library in
// widgets/src/library.tsx.
//
// The company comes only from the verified token (forTenant); no input here
// names a company or user.
import { z } from "zod";
import type { Query } from "./db.js";
import { listOrders, listOrdersInput, salesSummary } from "./orders.js";
import { runBusinessQuestion } from "./sales.js";

export const DASHBOARD_PANELS = [
  "revenue_by_month",
  "top_products",
  "top_customers",
  "revenue_by_category",
  "revenue_by_city",
  "repeat_customers",
  "recent_orders",
] as const;
export type DashboardPanel = (typeof DASHBOARD_PANELS)[number];

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.");

export const dashboardInput = z
  .object({
    panels: z
      .array(z.enum(DASHBOARD_PANELS))
      .min(1)
      .max(4)
      .describe(
        "The panels the user's intent needs, most important first (1 to 4; duplicates are ignored). " +
          "revenue_by_month: revenue over time. top_products: best sellers by revenue. top_customers: biggest buyers. " +
          "revenue_by_category: revenue per product category. revenue_by_city: revenue per customer city. " +
          "repeat_customers: customers who ordered more than once. recent_orders: the latest five orders.",
      ),
    from: date.optional().describe("Only sales on or after this date (YYYY-MM-DD). Applies to the KPI row and to the month, product and customer panels."),
    to: date.optional().describe("Only sales on or before this date (YYYY-MM-DD)."),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { message: "from must be on or before to.", path: ["from"] });
export type DashboardInput = z.infer<typeof dashboardInput>;

export type Kpi = { label: string; value: number; format: "money" | "count" };
export type BarRow = { label: string; value: number; detail?: string };
export type Panel =
  | { id: DashboardPanel; kind: "bars"; title: string; subtitle: string; rows: BarRow[] }
  | { id: DashboardPanel; kind: "table"; title: string; subtitle: string; columns: string[]; rows: (string | number)[][] };

export type Dashboard = { title: string; period: string; kpis: Kpi[]; panels: Panel[] };

const PANEL_ROWS = 8;
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const str = (v: unknown) => (v == null ? "" : String(v));

async function buildPanel(query: Query, orgId: string, id: DashboardPanel, range: { from?: string; to?: string }, period: string): Promise<Panel> {
  switch (id) {
    case "revenue_by_month": {
      const s = await salesSummary(query, orgId, { group_by: "month", ...range, limit: 12 });
      return { id, kind: "bars", title: "Revenue by month", subtitle: period, rows: s.groups.map((g) => ({ label: str(g.month), value: num(g.revenue), detail: `${num(g.orders)} orders` })) };
    }
    case "top_products": {
      const s = await salesSummary(query, orgId, { group_by: "product", ...range, limit: PANEL_ROWS });
      return { id, kind: "bars", title: "Top products", subtitle: period, rows: s.groups.map((g) => ({ label: g.sku ? `${str(g.product)} (${str(g.sku)})` : str(g.product), value: num(g.revenue), detail: `${num(g.units)} units` })) };
    }
    case "top_customers": {
      const s = await salesSummary(query, orgId, { group_by: "customer", ...range, limit: PANEL_ROWS });
      return { id, kind: "bars", title: "Top customers", subtitle: period, rows: s.groups.map((g) => ({ label: str(g.customer), value: num(g.revenue), detail: `${num(g.orders)} orders` })) };
    }
    case "revenue_by_category": {
      const a = await runBusinessQuestion(query, orgId, "revenue_by_category", PANEL_ROWS);
      return { id, kind: "bars", title: "Revenue by category", subtitle: "All time", rows: a.rows.slice(0, PANEL_ROWS).map((r) => ({ label: str(r.category), value: num(r.revenue), detail: `${num(r.units)} units` })) };
    }
    case "revenue_by_city": {
      const a = await runBusinessQuestion(query, orgId, "revenue_by_city", PANEL_ROWS);
      return { id, kind: "bars", title: "Revenue by city", subtitle: "All time", rows: a.rows.slice(0, PANEL_ROWS).map((r) => ({ label: str(r.city), value: num(r.revenue), detail: `${num(r.customers)} customers` })) };
    }
    case "repeat_customers": {
      const a = await runBusinessQuestion(query, orgId, "repeat_customers", PANEL_ROWS);
      return {
        id,
        kind: "table",
        title: "Repeat customers",
        subtitle: "All time",
        columns: ["Customer", "Orders", "First order", "Last order"],
        rows: a.rows.slice(0, PANEL_ROWS).map((r) => [str(r.customer), num(r.orders), str(r.first_order), str(r.last_order)]),
      };
    }
    case "recent_orders": {
      const page = await listOrders(query, orgId, listOrdersInput.parse({ page_size: 5 }));
      return {
        id,
        kind: "table",
        title: "Recent orders",
        subtitle: "Newest first",
        columns: ["Order", "Date", "Customer", "Total"],
        rows: page.orders.map((o) => [str(o.order_number), str(o.order_date), str(o.customer), num(o.total)]),
      };
    }
  }
}

/** Build the whole screen: the KPI row, then each chosen panel once, in the order asked. */
export async function buildDashboard(query: Query, orgId: string, input: DashboardInput): Promise<Dashboard> {
  const range = { ...(input.from ? { from: input.from } : {}), ...(input.to ? { to: input.to } : {}) };
  const period = input.from || input.to ? `${input.from ?? "the start"} to ${input.to ?? "today"}` : "All time";
  const totals = (await salesSummary(query, orgId, { group_by: "month", ...range, limit: 1 })).totals;
  const kpis: Kpi[] = [
    { label: "Revenue", value: num(totals.revenue), format: "money" },
    { label: "Orders", value: num(totals.orders), format: "count" },
    { label: "Units", value: num(totals.units), format: "count" },
  ];
  const panels: Panel[] = [];
  for (const id of [...new Set(input.panels)]) panels.push(await buildPanel(query, orgId, id, range, period));
  return { title: "Sales dashboard", period, kpis, panels };
}

/** The text the model reads (it doesn't see the screen): the totals and each panel's top rows. */
export function dashboardText(d: Dashboard): string {
  const kpis = d.kpis.map((k) => `${k.label} ${k.format === "money" ? k.value.toFixed(2) : k.value}`).join(", ");
  const panels = d.panels.map((p) => {
    const top =
      p.kind === "bars"
        ? p.rows.slice(0, 3).map((r) => `${r.label} ${r.value.toFixed(2)}`).join("; ")
        : p.rows.slice(0, 3).map((r) => r.join(" / ")).join("; ");
    return `- ${p.title} (${p.subtitle}): ${top || "no rows"}`;
  });
  return `Sales dashboard (${d.period}): ${kpis}.\n${panels.join("\n")}\nThe dashboard is shown to the user; amounts are in the company's currency.`;
}
