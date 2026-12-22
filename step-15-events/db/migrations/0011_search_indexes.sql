-- Indexes for search at a larger size, and a vector search that stays correct
-- for every company (book lesson 19.15). Measured with scripts/explain-search.mjs
-- and scripts/index-trial.mjs (see NOTES.md):
--   - Up to about a thousand passages per company, Postgres reads the company's
--     rows by org_id and compares each one: under 10 ms, no vector index needed.
--   - From about 5,000 passages for one company it picks the HNSW index by itself
--     (1.6 ms against 42 ms reading every row).

-- 1. Iterative index scans for the connector role.
-- An HNSW index search takes the ~40 nearest vectors in the WHOLE table and only
-- then applies the company filter (org_id = $1, and row-level security). For a
-- small company in a big shared table, most of those 40 belong to others, so the
-- search came back with 1 or 0 passages instead of 3, and would wrongly abstain.
-- pgvector 0.8 can keep scanning until enough rows pass the filter;
-- strict_order keeps the results exactly nearest first. A role setting applies
-- to every new connection of the connector (Hyperdrive's included), with no
-- code change. Loading pgvector first lets the owner name its setting: before
-- that, Postgres treats the name as unknown and refuses it.
select '[1]'::vector;
alter role stockroom_connector set hnsw.iterative_scan = 'strict_order';

-- 2. The product searches get their indexes too, for when catalogs grow.
-- Vectors, the same kind of index as policy_passages_embedding_idx (migration 0010).
create index if not exists products_description_embedding_idx
  on public.products using hnsw (description_embedding vector_cosine_ops);
-- Words: the exact expression SEARCH_PRODUCT_WORDS_SQL uses, so Postgres can match it.
create index if not exists products_words_idx
  on public.products using gin (to_tsvector('english', name || ' ' || coalesce(description, '')));
