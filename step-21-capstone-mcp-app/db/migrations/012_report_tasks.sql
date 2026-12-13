-- 012_report_tasks.sql (step 14)
-- Sales reports as MCP tasks (the Tasks extension), still run by the step 13
-- Workflow. What a task needs that a report did not have yet:
--
--   * to_year: a report may now cover a range of whole years (year to
--     to_year, at most five). NULL means one year, as every report from step
--     13 is, so existing rows keep their meaning.
--   * orders_total: how many orders the report will read, counted by the
--     check-starter step. The size question shows it to the user.
--   * Two new statuses:
--       awaiting_input  the task is in input_required: a report over more
--                       than a year waits for its starter to confirm the size;
--       cancelled       the task was cancelled (tasks/cancel or cancel_report),
--                       the size was declined, or its starter left while it waited.
--
-- Widening only: no row changes, no column is removed, and every value the
-- old checks allowed is still allowed.

ALTER TABLE public.sales_reports ADD COLUMN IF NOT EXISTS to_year INTEGER;
ALTER TABLE public.sales_reports ADD COLUMN IF NOT EXISTS orders_total INTEGER;

ALTER TABLE public.sales_reports DROP CONSTRAINT IF EXISTS sales_reports_status_check;
ALTER TABLE public.sales_reports ADD CONSTRAINT sales_reports_status_check
    CHECK (status IN ('queued', 'running', 'awaiting_input', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled'));

ALTER TABLE public.sales_reports DROP CONSTRAINT IF EXISTS sales_reports_to_year_check;
ALTER TABLE public.sales_reports ADD CONSTRAINT sales_reports_to_year_check
    CHECK (to_year IS NULL OR (to_year > year AND to_year <= year + 4));

ALTER TABLE public.sales_reports DROP CONSTRAINT IF EXISTS sales_reports_orders_total_check;
ALTER TABLE public.sales_reports ADD CONSTRAINT sales_reports_orders_total_check
    CHECK (orders_total IS NULL OR orders_total >= 0);

-- The connector role may set the count (a progress column). to_year is set
-- only when the report is created (INSERT), never changed afterwards.
GRANT UPDATE (orders_total) ON public.sales_reports TO step08_connector;
