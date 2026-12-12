-- 009_draft_idempotency.sql (step 11)
-- submit_draft places an order from the user's draft, kept in their UserState
-- Durable Object, and clears the draft only after the order is saved. If the
-- clear fails (or the call is retried, or two submits race), the same draft
-- could be submitted twice. Each draft carries a draftId, stored here with the
-- order it became, and unique per company: a second insert for the same draft
-- does nothing, and submit_draft returns the order already placed.
--
-- Additive only: a nullable column and a partial unique index. Existing rows
-- keep NULL and are not affected; orders created by create_order stay NULL.
-- The connector role already has table-level SELECT and INSERT on orders
-- (006), which covers the new column; no new grant is needed, and row-level
-- security (005) applies to it like every other column.

ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS source_draft_id TEXT;

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_source_draft_id_format;
ALTER TABLE public.orders ADD CONSTRAINT orders_source_draft_id_format
    CHECK (source_draft_id IS NULL OR source_draft_id ~ '^[A-Za-z0-9-]{8,64}$');

CREATE UNIQUE INDEX IF NOT EXISTS orders_org_source_draft_uq
    ON public.orders (org_id, source_draft_id)
    WHERE source_draft_id IS NOT NULL;
