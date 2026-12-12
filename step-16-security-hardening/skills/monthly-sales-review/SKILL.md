# Monthly Sales Review

## Purpose
Guide the model through preparing a monthly sales review using this server's tools. Use this skill when the user asks for a monthly sales summary, top products, top customers, or a narrative review with recommendations.

## When to use
- User asks "how did we do last month?"
- User asks for "monthly sales review"
- User asks for "revenue by month" or "top products last quarter"
- User wants a narrative summary with recommendations

## Procedure
1. Call `get_sales_summary` with `by: "month"` to get monthly totals
2. Call `get_sales_summary` with `by: "product"` to get top products
3. Call `get_sales_summary` with `by: "customer"` to get top customers
4. Call `list_orders` with the current month's date range to see recent orders
5. Write a short narrative summary: total revenue, top product, top customer, any notable trends
6. If the user wants a visual, reference the `ui://sales-chart` widget from `get_sales_summary`
7. If the user wants to act on the data, reference `create_order` or `list_orders`

## Tools to use
- `get_sales_summary` — monthly, product and customer totals
- `list_orders` — recent orders with filters and pagination
- `answer_business_question` — named questions like monthly_revenue

## Output format
Return a short narrative (2-3 paragraphs) with:
- Total revenue for the period
- Top product and its revenue
- Top customer and their spend
- One recommendation based on the data

## Example
User: "How did we do in January?"
Model: "Your January revenue was $15,250. Your top product was Widget A ($4,500), and your top customer was Alice Chen ($3,200). Recommendation: Widget A is your strongest product—consider running a promotion on complementary items."
