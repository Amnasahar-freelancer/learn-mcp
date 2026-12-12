-- 009_least_privilege_role.sql
-- Migration 9: Create the connector role the Worker uses.
-- NOBYPASSRLS means row-level security policies apply to this role.
-- The role can read and write business tables but cannot change the schema.
-- The owner role (used by migrations) is separate.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_connector') THEN
    CREATE ROLE mcp_connector NOLOGIN NOINHERIT NOBYPASSRLS;
  END IF;
END $$;

-- Grant only what the Worker needs on business tables.
GRANT SELECT, INSERT, UPDATE, DELETE ON customers TO mcp_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON categories TO mcp_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON products TO mcp_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON orders TO mcp_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON order_items TO mcp_connector;
GRANT SELECT ON staging.flat_sales TO mcp_connector;

-- Grant usage on the sequence for order_items.item_id.
GRANT USAGE, SELECT ON SEQUENCE order_items_item_id_seq TO mcp_connector;

-- Deny schema changes explicitly.
REVOKE CREATE ON SCHEMA public FROM mcp_connector;
REVOKE ALL ON SCHEMA public FROM mcp_connector;
GRANT USAGE ON SCHEMA public TO mcp_connector;

-- Explicitly deny TRUNCATE (row-level security does not apply to TRUNCATE).
REVOKE TRUNCATE ON customers FROM mcp_connector;
REVOKE TRUNCATE ON categories FROM mcp_connector;
REVOKE TRUNCATE ON products FROM mcp_connector;
REVOKE TRUNCATE ON orders FROM mcp_connector;
REVOKE TRUNCATE ON order_items FROM mcp_connector;
REVOKE TRUNCATE ON staging.flat_sales FROM mcp_connector;
