// The search queries, in a file with no imports so that Node scripts
// (npm run eval:retrieval) can import the exact SQL the tools run, and never a
// copy that could drift. policy-tools.ts re-exports them for the query checks.
//
// Every query is filtered by the caller's company ($1, from the verified token)
// and runs through forTenant(), so row-level security filters it a second time.
// Only rows of the question's model are compared ($3).

/**
 * The three passages nearest the question. Ordering by the distance operator
 * itself (not by similarity) lets Postgres use the HNSW index when the table
 * grows. $1 company, $2 the question's vector, $3 the model.
 */
export const SEARCH_PASSAGES_SQL = `
  select p.document_id, d.title, p.line, p.content,
         (1 - (p.embedding <=> $2::vector))::float8 as similarity
  from policy_passages p
  join policy_documents d on d.org_id = p.org_id and d.document_id = p.document_id
  where p.org_id = $1 and p.embedding_model = $3
  order by p.embedding <=> $2::vector
  limit 3`;

/** Which models the company's passages were embedded with, to explain an empty search. $1 company. */
export const PASSAGE_MODELS_SQL = `
  select embedding_model, count(*)::int as passages
  from policy_passages
  where org_id = $1
  group by embedding_model
  order by embedding_model`;

/** The products nearest a description. $1 company, $2 the vector, $3 the model, $4 how many. */
export const SEARCH_PRODUCTS_SQL = `
  select product_id, name, description, list_price::float8 as list_price,
         (1 - (description_embedding <=> $2::vector))::float8 as similarity
  from products
  where org_id = $1 and description_embedding_model = $3
  order by description_embedding <=> $2::vector
  limit $4`;

/**
 * Products by words (search by words, beside search by meaning): name and
 * description against ANY of the question's words, best match first.
 * plainto_tsquery joins words with AND, so its text is rejoined with OR. The
 * 'english' setting drops words such as "the" and keeps size codes such as 950g
 * whole, which embeddings can't tell apart. $1 company, $2 the question, $3 how many.
 */
export const SEARCH_PRODUCT_WORDS_SQL = `
  select product_id, name, description, list_price::float8 as list_price,
         ts_rank(to_tsvector('english', name || ' ' || coalesce(description, '')), q.query)::float8 as rank
  from products,
       lateral (select nullif(replace(plainto_tsquery('english', $2)::text, ' & ', ' | '), '')::tsquery as query) q
  where org_id = $1 and q.query is not null
    and to_tsvector('english', name || ' ' || coalesce(description, '')) @@ q.query
  order by rank desc, product_id
  limit $3`;

/** Which models the company's product descriptions were embedded with. $1 company. */
export const PRODUCT_MODELS_SQL = `
  select description_embedding_model as embedding_model, count(*)::int as products
  from products
  where org_id = $1 and description_embedding_model is not null
  group by description_embedding_model
  order by description_embedding_model`;
