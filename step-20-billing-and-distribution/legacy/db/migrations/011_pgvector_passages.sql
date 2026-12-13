-- 011_pgvector_passages.sql
-- Migration 11: Enable pgvector and create policy document storage.
-- policy_passages stores one passage per rule with its embedding, so every
-- answer can cite document + line. Products get a description and its embedding.

-- Enable the vector extension.
CREATE EXTENSION IF NOT EXISTS vector;

-- Policy documents: one per company, with a name and current version.
CREATE TABLE IF NOT EXISTS policy_documents (
    document_id TEXT NOT NULL,
    org_id TEXT NOT NULL,
    name TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, document_id),
    CONSTRAINT fk_policy_documents_org
        FOREIGN KEY (org_id)
        REFERENCES tenants (org_id)
);

-- Policy passages: one passage per rule, with embedding for semantic search.
CREATE TABLE IF NOT EXISTS policy_passages (
    passage_id SERIAL NOT NULL,
    org_id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    line INTEGER NOT NULL,
    content TEXT NOT NULL,
    embedding vector(1024),
    PRIMARY KEY (org_id, passage_id),
    CONSTRAINT fk_policy_passages_doc
        FOREIGN KEY (org_id, document_id)
        REFERENCES policy_documents (org_id, document_id)
);

-- Product descriptions and embeddings for product search by meaning.
ALTER TABLE products ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- Row-level security on the new tables, exactly like step 6.
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY policy_documents_tenant_isolation ON policy_documents
    FOR ALL TO PUBLIC
    USING (org_id = current_setting('app.tenant_id', true))
    WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY policy_passages_tenant_isolation ON policy_passages
    FOR ALL TO PUBLIC
    USING (org_id = current_setting('app.tenant_id', true))
    WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Grant the connector role access.
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents TO mcp_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_passages TO mcp_connector;
GRANT USAGE, SELECT ON SEQUENCE policy_passages_passage_id_seq TO mcp_connector;
