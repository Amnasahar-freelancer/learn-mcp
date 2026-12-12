Live `/mcp` URL: https://learn-mcp-step-08.amnasahar-best.workers.dev/mcp

# Step 08 notes: search by meaning with pgvector

> **Status (2026-12-11):** deployed (version `79bed1be-9061-4acc-853f-7d890ae9de8d`)
> and working in claude.ai (cited answers, an abstention and product search;
> screenshots `Q-A FROM CLAUDE*.png`). The real-model `npm run eval:retrieval`
> is done: 10/10 found, 2/2 abstentions. **Not complete yet:** the measured
> thresholds (0.55 policy, 0.575 product) are not deployed; ChatGPT is not
> tested and has no screenshot; `claude.png` and `chatgpt.png` are missing; no
> defence video; the reflection is empty; the step is not committed, tagged or
> submitted.

## Production resources

| Resource | Value |
|----------|-------|
| Worker | `learn-mcp-step-08` |
| Neon | database `step08_shared` on the Step 07 project's branch (endpoint `ep-shy-brook…`), migrations 001–007, pgvector 0.8.7 |
| Connector role | `step08_connector`: LOGIN, NOBYPASSRLS, not superuser |
| Hyperdrive | `ee32de79…` (`learn-mcp-step-08-shared`) → `step08_shared` as `step08_connector`, caching off. Before: database `step08` as `neondb_owner` on the old endpoint, caching on |
| D1 | `learn-mcp-step-08-auth`, migrations 0000 and 0001 |
| Secrets | `BETTER_AUTH_SECRET` rotated, `BETTER_AUTH_URL` set; the old `DATABASE_URL` secret is unused and left in place |

## What was built

The step 7 multi-tenant sales server (copied by the "Copying a step" process),
now with search by meaning. 15 tools: the 12 from step 7 plus:

| Tool | Who | What it does |
|------|-----|--------------|
| `search_sales_policy` | any member, read-only | embeds the question, finds the 3 nearest rules in the **latest version** of each of the company's policy documents, returns each with document, line, title, version and similarity, and tells the model to cite (document, line). Below the threshold it returns `abstained: true`, no passages, and a message telling the model to say the policies don't cover it. |
| `find_products` | any member, read-only | finds products by what they are for, from their descriptions ("something for keeping vaccines cold" → GAD-C). Abstains below its own threshold. |
| `add_policy_document` | admin only | splits a document into one passage per numbered rule, embeds them through the `AI` binding, and stores them as a **new version** in one transaction. Search reads only the latest version, so this replaces the document in search without deleting the old version. |

### Design decisions

- **Same tables, same row-level security.** `policy_documents`, `policy_passages`
  and `products.description_embedding` live in the step 7 Neon database with
  `org_id` first in every key and forced RLS (`USING` and `WITH CHECK` on
  `app.tenant_id`). Searches also say `WHERE org_id = $1` (defence in depth).
- **One passage per numbered rule**, so a citation is a real line a person can
  check. `src/policy-text.ts` rejects documents with no rules, rules out of
  order, more than 50 rules, a rule over 1,000 characters, or more than 20,000
  characters.
- **Versioned, never overwritten.** The connector role may only `SELECT` and
  `INSERT` the policy tables (no UPDATE, DELETE or TRUNCATE; a migration test
  checks this). The embed script skips a document whose rules are unchanged.
- **Embeddings:** `@cf/baai/bge-m3` (1,024 numbers) through the Worker's `AI`
  binding. `embed()` fails loudly unless every vector has exactly 1,024 finite,
  non-zero numbers; nothing is saved when the model fails. The question and the
  passages must use the same model, because similarity only means something
  between vectors from the same model's space.
- **Test embedder** (`src/test-embedder.ts`, chosen with `EMBEDDER=test`): a
  deterministic word-hash embedder, so unit tests and CI need no network and no
  Cloudflare login. Each embedder has its own thresholds in
  `src/search-config.ts`. (The tests run Vitest in Node with PGlite plus the
  official `@electric-sql/pglite-pgvector` extension, not the Workers pool, so
  no remote bindings are ever used in tests.)
- **Enterprise tier fails closed before embedding.** As in step 7, only the
  shared Hyperdrive is bound; an enterprise company gets
  `database_not_configured` and no Workers AI call is made.
- **Security fix carried in:** the old step 08 build had an `x-test-auth`
  header backdoor. This build is the verified step 7 code, which has none.
  Rotating `BETTER_AUTH_SECRET` and deploying closes it on the live Worker.

## Sample policies

`policies/company-a/` and `policies/company-b/`: discounts, returns and credit
terms, five numbered rules each. Company A allows 15% without approval; company
B only 10% and no first-order discount, so the same question gets each
company's own rule.

```
npm run embed -- <company-id> --target shared --policies company-a --products                         # dry run
npm run embed -- <company-id> --target shared --policies company-a --products --confirm step08_shared  # for real
```

## Measuring retrieval

`evals/retrieval.json`: 12 questions in the customer's own words, 6 per company
(5 answered by a specific document and line, 1 off-topic that must abstain).

```
npm run eval:retrieval -- --embedder test            # offline, as in CI
npm run eval:retrieval -- --sweep                    # real model, threshold sweep
```

| Embedder | Threshold | Found in top 3 | Correct abstentions |
|----------|-----------|----------------|---------------------|
| test (CI baseline) | 0.25 | 6/10 | 2/2 |
| bge-m3, observed live through the Worker | 0.5 | 10/10 | 2/2 |
| bge-m3, `npm run eval:retrieval` (2026-12-11) | 0.5 | 10/10 | 2/2 |
| bge-m3, `npm run eval:retrieval` (2026-12-11, chosen) | **0.55** | **10/10** | **2/2** |

The formal run with the real model: the best similarity of an answerable
question was 0.627 to 0.830; the two off-topic questions peaked at 0.446 and
0.465. `--sweep` gives 10/10 and 2/2 at every threshold from 0.475 to 0.625
(0.45 lets one off-topic question through; 0.65 loses three answers). One
question ("opened the box but never used the item") ranks returns:4 first and
the expected returns:2 second, so it counts as found in the top three. The
`workers-ai` baseline in `evals/retrieval.json` is now 10 found, 2 abstentions,
so `npm run eval:retrieval` exits 1 if the real model drops.

Re-checked on the production data (step08_shared, as `step08_connector`, read
only) with the Worker's own SQL: 5/5 answerable questions cite the expected
rule, and 4/4 off-topic questions abstain (dress code 0.446, weather 0.345,
annual leave **0.478**, courier 0.444). The annual-leave question is why 0.5
was too close; 0.55 leaves about 0.07 on each side. The same first-order
discount question gives each company its own rule: company A's 15% limit (or
12% in its version 2), and company B's "no first-order discount".

### Product search threshold

Measured on the production catalog (9 products) with 12 requests for products
it has and 12 for things it doesn't:

| Threshold | Right product kept | Off-topic abstained |
|-----------|--------------------|---------------------|
| 0.45 (old placeholder) | 12/12 | 5/12 |
| 0.50 | 12/12 | 9/12 |
| 0.525 | 12/12 | 11/12 |
| **0.575 (chosen)** | **11/12** | **12/12** |
| 0.65 | 9/12 | 12/12 |

The two sets overlap: the lowest right answer is 0.538 ("keep medicine chilled
while travelling" → GAD-C) and the highest off-topic is 0.560 ("a cotton
t-shirt" → a storage bin). No threshold gets both to 12/12, so 0.575 prefers
saying "nothing like that" to suggesting a wrong product. At 0.45, "a fresh
pizza for lunch" returned Widget B.

**CI:** `npm test` runs the question set with the test embedder
(`test/search.test.ts`, "does not drop below the recorded baseline") and fails
if either number falls below the baseline in `evals/retrieval.json`.
`npm run eval:retrieval` exits 1 on a drop too.

**Threshold chosen:** for the test embedder, 0.25 (the sweep showed 0.2 finds
one more answer but wrongly answers an off-topic question). For bge-m3, 0.55
for policies and 0.575 for products (`src/search-config.ts`), from the measured
runs above. **Not yet live:** the deployed version `79bed1be` still uses 0.5
and 0.45 until the Worker is deployed again.

### Words beside meaning (product codes)

| Question | Search by words (`sku`/`name` ILIKE) | Search by meaning (test embedder) |
|----------|--------------------------------------|-----------------------------------|
| "Do we sell WID-B?" | WID-B | WID-B first, similarity 0.09 (below threshold → abstains) |
| "Do we sell GAD-C?" | GAD-C | wrong products, ≤ 0.14 (abstains) |
| "Do we sell TL-01?" | TL-01 | nothing similar (abstains) |

Codes are identifiers, not meaning, so word search wins 3/3. They are already
answered exactly by the step 6 tools (`list_orders` by `sku`), and
`find_products` abstains rather than guessing, so no hybrid search was added.
Re-check with bge-m3 in the measured run.

### Index and cost

- `EXPLAIN` at this size (9 products, 15 rules per company) uses a sequential
  scan plus sort: cheaper than the index for a handful of rows. With sequential
  scans disabled, the plan is `Index Scan using products_description_embedding_hnsw`,
  so the HNSW indexes (`vector_cosine_ops`) are valid and will be chosen once
  the tables grow into the thousands of rows, where an exact scan of every
  1,024-number vector starts to cost milliseconds per query.
- **Storage:** one `vector(1024)` is 4,100 bytes, so 1,000 passages ≈ 4 MB of
  vectors plus about as much again for the HNSW index (≈ 10 MB with text).
- **Workers AI:** a rule is about 30 tokens, so 1,000 passages ≈ 30,000 tokens
  to embed once, a fraction of a cent at bge-m3's per-million-token price (check
  the current Workers AI pricing page). Each search embeds one short question.

## Tests

`npm test`: 182 tests in 9 files, all passing (3 of them send a real signed access token to `/mcp`: accepted, refused when tampered with, refused once the membership is gone); `npm run typecheck` is clean;
`npx wrangler deploy --dry-run` lists SETTINGS (KV), DB (D1
`learn-mcp-step-08-auth`), HYPERDRIVE and AI.

- `test/search.test.ts` (28): citations with document and line, closest
  first; each company gets its own rule; **for every question in the set,
  neither company sees a passage only the other has**; abstention below the
  threshold and with no documents; READ ONLY transaction with the company set;
  the question is only a parameter; `find_products` by meaning, company-scoped
  and abstaining; `add_policy_document` admin-only, versioned replace,
  invalid and oversized documents, nothing saved on model failure; enterprise
  fails closed with zero embedding calls; bge-m3 used through the AI binding;
  vector validation and batching; the CI gate.
- `test/matrix.test.ts`: both search queries and both policy tables added to
  the data matrix and the query scan. Planted bug: removing
  `WHERE p.org_id = $1` from the policy search is caught.
- `test/migrations.test.ts`: the new tables are RLS-forced, the connector may
  only SELECT/INSERT them, UPDATE/DELETE/TRUNCATE are refused.
- Planted bugs in `src/search.ts` (no threshold, all versions searched, no
  admin check, embedding before the enterprise check, reversed sort) each fail
  1 to 4 tests.

## Screenshots and defence

- `claude.png`, `chatgpt.png`: _pending_: a cited policy
  answer and an abstention in each client.
- Project defence video: _pending_.

## Reflection

What I learned:
What was hard and how I got past it:
What I will learn next on my own:
