-- 005_row_level_security.sql
-- Row-level security (book lessons 19.8 and 19.9): the database itself keeps
-- each company's rows apart, as a second guard behind the tools' WHERE clauses.
--
-- For every table that holds company data:
--   * ENABLE ROW LEVEL SECURITY turns the policies on.
--   * FORCE ROW LEVEL SECURITY applies them to the table's owner too, so no
--     role we connect as can skip them by accident (roles with BYPASSRLS, such
--     as Neon's neondb_owner, still skip them: the server never uses one).
--   * One policy for ALL commands and ALL roles (PUBLIC):
--       USING      which existing rows a query may see, update or delete;
--       WITH CHECK which rows an INSERT or UPDATE may write.
--     Both compare org_id with the company set for the current transaction by
--     set_config('app.tenant_id', <company>, true).
--
-- Failing closed: current_setting('app.tenant_id', true) is NULL (or '' after
-- an earlier transaction) when no company is set, and org_id never equals
-- either, so a query with no company sees no rows and can write none.

DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY[
        'public.customers', 'public.categories', 'public.products',
        'public.orders', 'public.order_items',
        'staging.flat_sales', 'staging.order_lines', 'staging.orders_2nf'
    ] LOOP
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
        EXECUTE format(
            'CREATE POLICY tenant_isolation ON %s FOR ALL TO PUBLIC
                 USING (org_id = current_setting(''app.tenant_id'', true))
                 WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
            t);
    END LOOP;
END $$;
