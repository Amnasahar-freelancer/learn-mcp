-- 006_connector_role.sql
-- Two roles (book lesson 19.8):
--   * the OWNER role (neondb_owner on Neon) runs migrations and owns the tables;
--   * the CONNECTOR role, step06_connector, is the only role the Worker uses
--     (through Hyperdrive). It can read the business tables and record orders,
--     and nothing else: no schema changes, no TRUNCATE, no BYPASSRLS.
--
-- The role is created here in SQL, NOT in the Neon console: a role made in the
-- console or through the API joins neon_superuser and gets BYPASSRLS, which
-- skips every policy. It is created without a password (NOLOGIN); the
-- scripts/configure-hyperdrive.mjs script gives it a generated password and
-- LOGIN, and hands that only to Hyperdrive, so no password is ever committed.
--
-- Roles belong to the whole Neon branch, grants to one database, so the name
-- is step-specific: later steps' roles never share this one's rights.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'step06_connector') THEN
        -- Every other attribute (SUPERUSER, CREATEDB, CREATEROLE, REPLICATION)
        -- defaults to NO; a non-superuser owner may not even name some of them.
        CREATE ROLE step06_connector NOLOGIN NOINHERIT NOBYPASSRLS;
    END IF;
END $$;

-- Even if the role already existed: no BYPASSRLS, and refuse to go on if it
-- has any power that would let it skip the policies or change the schema.
ALTER ROLE step06_connector NOBYPASSRLS;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'step06_connector'
               AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)) THEN
        RAISE EXCEPTION 'step06_connector has a privileged attribute; fix it by hand before migrating';
    END IF;
END $$;

-- Connect to this database and see the two schemas; create nothing in them.
DO $$
BEGIN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO step06_connector', current_database());
END $$;
GRANT USAGE ON SCHEMA public, staging TO step06_connector;
REVOKE CREATE ON SCHEMA public, staging FROM step06_connector;

-- Least privilege: exactly what the tools need.
--   reads:  every tool;  inserts: create_order (an order and its lines).
-- No UPDATE or DELETE: no tool changes or removes rows yet.
GRANT SELECT ON public.customers, public.categories, public.products,
                public.orders, public.order_items, staging.flat_sales
    TO step06_connector;
GRANT INSERT ON public.orders, public.order_items TO step06_connector;

-- Row-level security does not apply to TRUNCATE, so no role may truncate a
-- business table: not the connector, not PUBLIC, and not the owner either
-- (the owner keeps the right to grant it back, by hand, if ever needed).
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM PUBLIC, step06_connector, CURRENT_USER;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA staging FROM PUBLIC, step06_connector, CURRENT_USER;
