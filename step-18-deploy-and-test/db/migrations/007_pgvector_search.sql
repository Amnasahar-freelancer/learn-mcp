-- Step 08: search by meaning with pgvector, in the same database, the same
-- tables and the same row-level security as the rest of the business data.
--
-- * products get a plain-language description and its embedding, so
--   find_products can search them by meaning.
-- * policy_documents and policy_passages hold each company's sales policies,
--   one passage per numbered rule, each with its embedding.
--
-- Embeddings come from bge-m3 on Workers AI: 1,024 numbers per text. The
-- question and the passages must use the same model, or their numbers are not
-- comparable.
--
-- Documents are VERSIONED, never overwritten: add_policy_document inserts a
-- new version, and search reads only each document's latest version. So the
-- connector role needs only SELECT and INSERT here (no UPDATE, no DELETE),
-- and an earlier version can always be read back.

CREATE EXTENSION IF NOT EXISTS vector;

-- ---------- products: description and its embedding ----------

ALTER TABLE products ADD COLUMN description TEXT CHECK (description IS NULL OR btrim(description) <> '');
ALTER TABLE products ADD COLUMN description_embedding vector(1024);

-- One plain sentence per sample product. Row-level security is forced on
-- products, so set the company for this transaction before updating its rows
-- (an owner without BYPASSRLS would otherwise see none of them).
SELECT set_config('app.tenant_id', 'demo-org', true);
UPDATE products AS p SET description = d.description
FROM (VALUES
  ('ACC-01', 'A set of three charging cables (USB-C, Lightning and micro-USB), each one metre long, for phones, tablets and headphones.'),
  ('ACC-02', 'An adjustable aluminium stand that holds a phone or small tablet upright on a desk for video calls and reading.'),
  ('GAD-A',  'A pocket-sized Bluetooth speaker with a twelve-hour battery, splash resistant for kitchens and bathrooms.'),
  ('GAD-B',  'A wireless barcode scanner for counting stock and checking prices on the shop floor, with a charging cradle.'),
  ('GAD-C',  'An insulated cooler box with a temperature display that keeps vaccines, medicine and fresh food cold for up to 48 hours.'),
  ('TL-01',  'A 40-piece tool kit with screwdrivers, pliers, a tape measure and a hammer in a carry case, for repairs and assembling shelves.'),
  ('WID-A',  'A small plastic storage bin for screws, bolts and spare parts, stackable on warehouse shelves.'),
  ('WID-B',  'A medium storage bin with a clear lid and label holder, for organising stock in a stockroom.'),
  ('WID-C',  'A large heavy-duty crate with handles for moving and storing bulky stock, rated for 30 kilograms.')
) AS d(sku, description)
WHERE p.org_id = 'demo-org' AND p.sku = d.sku;

-- Nearest-neighbour index for cosine distance (<=>). At a few hundred rows a
-- plain scan is just as fast; HNSW starts to matter at tens of thousands.
CREATE INDEX products_description_embedding_hnsw ON products USING hnsw (description_embedding vector_cosine_ops);

-- ---------- policy documents and passages ----------

CREATE TABLE policy_documents (
    org_id       TEXT        NOT NULL,
    document_id  TEXT        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
    version      INTEGER     NOT NULL CHECK (version >= 1),
    title        TEXT        NOT NULL CHECK (btrim(title) <> '' AND length(title) <= 120),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, document_id, version)
);

CREATE TABLE policy_passages (
    org_id       TEXT         NOT NULL,
    document_id  TEXT         NOT NULL,
    version      INTEGER      NOT NULL,
    line         INTEGER      NOT NULL CHECK (line >= 1),
    content      TEXT         NOT NULL CHECK (btrim(content) <> '' AND length(content) <= 1000),
    embedding    vector(1024) NOT NULL,
    PRIMARY KEY (org_id, document_id, version, line),
    -- The company is part of the reference, so a passage can only ever belong
    -- to a document of its own company.
    FOREIGN KEY (org_id, document_id, version) REFERENCES policy_documents (org_id, document_id, version)
);

CREATE INDEX policy_passages_embedding_hnsw ON policy_passages USING hnsw (embedding vector_cosine_ops);

-- Forced row-level security, exactly like every other business table: a
-- query with no company set sees nothing, and a row can only be written for
-- the company set in the transaction.
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_documents
    USING (org_id = current_setting('app.tenant_id', true))
    WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_passages
    USING (org_id = current_setting('app.tenant_id', true))
    WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector reads and adds documents; it never changes or deletes them.
GRANT SELECT, INSERT ON public.policy_documents, public.policy_passages TO step08_connector;
REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM PUBLIC, step08_connector, CURRENT_USER;
