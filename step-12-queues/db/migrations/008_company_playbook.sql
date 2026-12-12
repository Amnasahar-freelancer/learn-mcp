-- Step 10: each company's playbook, the settings the server turns into that
-- company's company-playbook skill (Skills over MCP).
--
-- * sales_targets, product_terms and sign_off_steps are plain data an admin
--   types in with update_company_playbook. The server renders them into the
--   skill as QUOTED DATA under a heading that says so, never as instructions.
-- * Versioned, never overwritten (as policy_documents in step 08): every
--   update inserts the next version and the skill reads the latest one, so
--   the connector role needs only SELECT and INSERT, and an earlier playbook
--   can always be read back.
-- * Same forced row-level security as every other business table, so a
--   company can read and write only its own playbook.

CREATE TABLE company_playbooks (
    org_id          TEXT        NOT NULL,
    version         INTEGER     NOT NULL CHECK (version >= 1),
    sales_targets   TEXT        NOT NULL DEFAULT '' CHECK (length(sales_targets) <= 500),
    product_terms   TEXT        NOT NULL DEFAULT '' CHECK (length(product_terms) <= 1000),
    sign_off_steps  TEXT[]      NOT NULL DEFAULT '{}' CHECK (cardinality(sign_off_steps) <= 8),
    updated_by      TEXT        NOT NULL CHECK (btrim(updated_by) <> '' AND length(updated_by) <= 200),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, version)
);

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbooks
    USING (org_id = current_setting('app.tenant_id', true))
    WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector reads and adds versions; it never changes or deletes them.
GRANT SELECT, INSERT ON public.company_playbooks TO step08_connector;
REVOKE TRUNCATE ON public.company_playbooks FROM PUBLIC, step08_connector, CURRENT_USER;
