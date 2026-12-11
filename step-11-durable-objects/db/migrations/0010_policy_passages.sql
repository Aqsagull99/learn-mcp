-- Search by meaning (book lessons 19.13 to 19.16): pgvector in the same database,
-- the same tables and the same row-level security as every other company row.
--
-- Run on every tenant database (npm run db:migrate:all): the shared one and each
-- enterprise company's dedicated one, so the tools never know which tier they use.

-- pgvector adds the vector type, the distance operators (<=> is cosine distance)
-- and the HNSW index. An extension is installed per database, not per branch.
create extension if not exists vector;

-- Migration 0007 took EXECUTE away from PUBLIC on every function created later in
-- schema public, and the extension's functions are such functions. The <=> operator
-- and the vector casts run them, so the connector gets them back by name: only the
-- extension's own functions, none of them SECURITY DEFINER.
do $$
declare
  f regprocedure;
begin
  for f in
    select p.oid::regprocedure
    from pg_proc p
    join pg_depend d on d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e'
    join pg_extension e on e.oid = d.refobjid
    where e.extname = 'vector'
  loop
    execute format('grant execute on function %s to stockroom_connector', f);
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- A company's policy documents. One row per document; its rules are passages.
create table public.policy_documents (
  org_id      text not null check (length(org_id) between 1 and 64),
  -- A short slug the citation uses, such as "discounts" or "credit-terms".
  document_id text not null check (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title       text not null check (length(trim(title)) between 1 and 200),
  updated_at  timestamptz not null default now(),
  -- The user who last loaded it, from the verified token (or "embed-script").
  updated_by  text not null,
  primary key (org_id, document_id)
);

-- One passage per rule. The company and the vector are on the same row on
-- purpose (lesson 19.13): a search filters by company and orders by distance in
-- one table, so the nearest candidates can't be filled with another company's rows.
create table public.policy_passages (
  org_id          text    not null check (length(org_id) between 1 and 64),
  document_id     text    not null,
  -- The line in the document where the rule is, counting the title and blank
  -- lines, so "Discounts, line 5" can be checked by opening the file.
  line            integer not null check (line > 0),
  content         text    not null check (length(trim(content)) between 1 and 2000),
  -- bge-m3 gives 1,024 numbers. The type refuses any other length.
  embedding       vector(1024) not null,
  -- The model that made the embedding. A question is only compared with passages
  -- from the same model; mixing models gives meaningless distances.
  embedding_model text    not null check (length(embedding_model) between 1 and 100),
  primary key (org_id, document_id, line),
  -- A new version of a document replaces its passages: deleting the document deletes them.
  foreign key (org_id, document_id) references public.policy_documents (org_id, document_id) on delete cascade
);

-- An approximate nearest-neighbour index, built now while the table is empty
-- (building one later on many rows is slow). At a few dozen passages per company
-- Postgres prefers an exact scan; step 8, instruction 8 checks with EXPLAIN.
-- vector_cosine_ops matches the <=> operator the search uses.
create index policy_passages_embedding_idx on public.policy_passages using hnsw (embedding vector_cosine_ops);

-- ---------------------------------------------------------------------------
-- Products: a plain description to search by meaning ("something for washing
-- dishes"), and its embedding. The embedding is filled by "npm run embed", not
-- here, because a migration can't call the model. Both are empty until then.
alter table public.products
  add column description text check (length(trim(description)) between 1 and 500),
  add column description_embedding vector(1024),
  add column description_embedding_model text,
  -- An embedding without its model name can't be compared safely, and the other way round.
  add constraint products_embedding_has_model check ((description_embedding is null) = (description_embedding_model is null));

-- One plain sentence per sample product of the demo company (org_demo, step 5).
-- seed-my-company.mjs copies whole rows, so a company seeded after this gets them too.
update public.products p
set description = d.description
from (values
  ('Basmati Rice 5kg',     'Long-grain aged basmati rice in a 5 kg bag, for biryani, pulao and everyday cooking.'),
  ('Sugar 1kg',            'Refined white sugar in a 1 kg pack, for tea, baking and sweets.'),
  ('Cooking Oil 5L',       'Vegetable cooking oil in a 5 litre can, for frying and everyday cooking.'),
  ('Desi Ghee 1kg',        'Pure clarified butter (desi ghee) in a 1 kg tin, for parathas, halwa and traditional dishes.'),
  ('Black Tea 950g',       'Strong black tea leaves in a 950 g jar, for brewing doodh patti and chai.'),
  ('Mango Juice 1L',       'Mango fruit drink in a 1 litre carton, served chilled.'),
  ('Chickpeas 1kg',        'Dried white chickpeas (chana) in a 1 kg bag, to soak and cook for curries and chaat.'),
  ('Red Lentils 1kg',      'Split red lentils (masoor dal) in a 1 kg bag that cook quickly into dal.'),
  ('Wheat Flour 10kg',     'Whole wheat flour (atta) in a 10 kg bag, for rotis and chapatis.'),
  ('Laundry Powder 1kg',   'Detergent powder in a 1 kg box, for washing clothes by hand or in a machine.'),
  ('Dish Soap 500ml',      'Liquid dishwashing soap in a 500 ml bottle that cuts grease on pots and plates.'),
  ('Biscuits Family Pack', 'A family pack of sweet tea biscuits for snacks and guests.'),
  ('Salted Crisps 150g',   'Salted potato crisps in a 150 g bag, a crunchy snack.'),
  ('Iodized Salt 800g',    'Fine iodized table salt in an 800 g pack, for cooking and the table.'),
  ('Saffron 1g',           'Pure saffron threads in a 1 g box, a costly spice for colour and aroma in rice and desserts.')
) as d (name, description)
where p.org_id = 'org_demo' and p.name = d.name;

-- ---------------------------------------------------------------------------
-- Row-level security, exactly as migration 0007: enabled and forced, one policy
-- for every role and command, USING for the rows a statement may see, WITH CHECK
-- for the rows it may write. No company set means no rows (fails closed).
do $$
declare
  t text;
begin
  foreach t in array array['public.policy_documents', 'public.policy_passages'] loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format(
      'create policy tenant_isolation on %s for all to public
         using (org_id = current_setting(''app.tenant_id'', true))
         with check (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
  end loop;
end
$$;

-- Row-level security doesn't cover TRUNCATE, so no role keeps it here either.
revoke truncate on public.policy_documents, public.policy_passages from public, stockroom_connector, neondb_owner;

-- What the connector needs and nothing more:
--   search_sales_policy reads documents and passages;
--   add_policy_document upserts a document and replaces its passages.
-- Products stay read-only for it (SELECT, from migration 0005, covers the new columns).
grant select, insert, update, delete on public.policy_documents to stockroom_connector;
grant select, insert, delete on public.policy_passages to stockroom_connector;
