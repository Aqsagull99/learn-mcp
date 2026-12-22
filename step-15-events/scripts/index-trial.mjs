// When does the vector index start to matter? (book lesson 19.15)
//
// Usage: node scripts/index-trial.mjs
//
// It creates a throwaway Neon branch (named index-trial-<time>, expiring in an
// hour, deleted at the end even if something fails), runs every migration on
// it, and fills policy_passages with random 1,024-number vectors:
//   - ten small companies of 500 passages each, and
//   - one big company that grows to 1,000, 5,000 and 10,000 passages.
// At each size it runs the tool's own search (src/search-sql.ts) for the big
// company and for a small one, and reports:
//   - the plan Postgres picks and its time (exact: every row of the company is compared),
//   - the time with the HNSW index forced, and how many of the exact top three it found,
//   - for the small company, how many rows the index returns with the company filter,
//     with pgvector's iterative scan off and on.
// Then it measures the storage per thousand passages (table and HNSW index).
//
// It runs as the owner role with the company set; the owner bypasses row-level
// security, so the plan's filter is the query's own org_id = $1.
// It needs .secrets.neon-test (NEON_API_KEY, NEON_PROJECT_ID), like the tests.
// Random vectors are a hard case for HNSW (real embeddings cluster), so the
// times and recall here are a cautious estimate.

import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import pg from "pg";
import { SEARCH_PASSAGES_SQL } from "../src/search-sql.ts";
import { migrate } from "./migrate-lib.mjs";
import { REAL_MODEL } from "./retrieval-lib.mjs";

const { NEON_API_KEY: apiKey, NEON_PROJECT_ID: projectId } = parseEnv(readFileSync(".secrets.neon-test", "utf8"));
const API = `https://console.neon.tech/api/v2/projects/${projectId}`;
const neon = async (method, path, body) => {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json", accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Neon API ${method} ${path}: ${response.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
};

const BIG = "org_big_trial";
const SMALL = Array.from({ length: 10 }, (_, i) => `org_small_trial_${i}`);

// A random vector per row, made inside Postgres (the WHERE ties the inner series to each row,
// so every row gets its own numbers instead of one shared vector).
const fill = (orgId, from, to) => `
  insert into policy_passages (org_id, document_id, line, content, embedding, embedding_model)
  select '${orgId}', 'synthetic', g, 'Synthetic passage ' || g,
         (select array_agg(random()::real - 0.5) from generate_series(1, 1024) d where g > 0)::vector,
         '${REAL_MODEL}'
  from generate_series(${from}, ${to}) g`;

const name = `index-trial-${Date.now()}`;
const created = await neon("POST", "/branches", {
  branch: { name, expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString() },
  endpoints: [{ type: "read_write" }],
});
const branchId = created.branch.id;
console.log(`Throwaway branch ${name} created.`);
let client;
try {
  const url = created.connection_uris[0].connection_uri;
  for (let attempt = 1; ; attempt++) {
    try {
      client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000, statement_timeout: 600_000 });
      await client.connect();
      break;
    } catch (error) {
      if (attempt >= 10) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
  await migrate({ connectionString: url, dir: "db/migrations", log: () => {} });

  for (const orgId of [BIG, ...SMALL]) {
    await client.query("insert into policy_documents (org_id, document_id, title, updated_by) values ($1, 'synthetic', 'Synthetic', 'trial')", [orgId]);
  }
  // Load the small companies with the index dropped (faster), then build it once and time it.
  await client.query("drop index policy_passages_embedding_idx");
  for (const orgId of SMALL) await client.query(fill(orgId, 1, 500));

  const randomVector = async () => (await client.query("select (select array_agg(random()::real - 0.5) from generate_series(1, 1024))::vector::text as v")).rows[0].v;
  const ms = (plan) => Number(/Execution Time: ([\d.]+)/.exec(plan.join("\n"))[1]);

  async function search(orgId, vector, settings) {
    await client.query("begin");
    try {
      await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
      for (const s of settings) await client.query(`set local ${s}`);
      const plan = (await client.query(`explain (analyze, costs off) ${SEARCH_PASSAGES_SQL}`, [orgId, vector, REAL_MODEL])).rows.map((r) => r["QUERY PLAN"]);
      const rows = (await client.query(SEARCH_PASSAGES_SQL, [orgId, vector, REAL_MODEL])).rows.map((r) => r.line);
      return { plan, ms: ms(plan), rows, usesIndex: plan.some((l) => l.includes("policy_passages_embedding_idx")) };
    } finally {
      await client.query("rollback");
    }
  }
  const FORCE = ["enable_seqscan = off", "enable_bitmapscan = off", "enable_sort = off"];

  let loaded = 0;
  let indexed = false;
  for (const size of [1000, 5000, 10000]) {
    await client.query(fill(BIG, loaded + 1, size));
    loaded = size;
    if (!indexed) {
      const start = Date.now();
      await client.query("create index policy_passages_embedding_idx on policy_passages using hnsw (embedding vector_cosine_ops)");
      console.log(`HNSW index built over ${SMALL.length * 500 + size} passages in ${((Date.now() - start) / 1000).toFixed(1)}s.`);
      indexed = true;
    }
    await client.query("analyze policy_passages");

    // Five questions per size: median times, and recall of the index against the exact answer.
    const runs = [];
    for (let i = 0; i < 5; i++) {
      const v = await randomVector();
      const exact = await search(BIG, v, []);
      const exactForced = await search(BIG, v, ["enable_indexscan = off"]);
      const hnsw = await search(BIG, v, FORCE);
      const smallExact = await search(SMALL[3], v, ["enable_indexscan = off"]);
      const smallOff = await search(SMALL[3], v, FORCE);
      const smallOn = await search(SMALL[3], v, [...FORCE, "hnsw.iterative_scan = strict_order"]);
      runs.push({ exact, exactForced, hnsw, smallExact, smallOff, smallOn });
    }
    const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const recall = (a, b) => a.filter((x) => b.includes(x)).length;
    console.log(`\nBig company with ${size} passages (${SMALL.length * 500 + size} in the table):`);
    console.log(`  plan the tool gets:  ${runs[0].exact.usesIndex ? "HNSW index" : "exact (company rows, then sort)"}, median ${median(runs.map((r) => r.exact.ms)).toFixed(1)} ms`);
    console.log(`  exact, no index:     median ${median(runs.map((r) => r.exactForced.ms)).toFixed(1)} ms`);
    console.log(`  HNSW forced:         median ${median(runs.map((r) => r.hnsw.ms)).toFixed(1)} ms, found ${runs.reduce((n, r) => n + recall(r.hnsw.rows, r.exactForced.rows), 0)}/15 of the exact top three`);
    console.log(`  small company (500), HNSW forced, iterative scan off: rows returned ${runs.map((r) => r.smallOff.rows.length).join(", ")} (of 3)`);
    console.log(`  small company (500), HNSW forced, iterative scan on (strict_order, as migration 0011 sets for the connector): rows returned ${runs.map((r) => r.smallOn.rows.length).join(", ")}, found ${runs.reduce((n, r) => n + recall(r.smallOn.rows, r.smallExact.rows), 0)}/15 of the exact top three, median ${median(runs.map((r) => r.smallOn.ms)).toFixed(1)} ms`);
  }

  const sizes = (await client.query(`
    select count(*)::int as rows,
           pg_table_size('policy_passages') as table_bytes,
           pg_relation_size('policy_passages_embedding_idx') as hnsw_bytes,
           pg_indexes_size('policy_passages') - pg_relation_size('policy_passages_embedding_idx') as other_index_bytes,
           avg(pg_column_size(embedding))::int as vector_bytes
    from policy_passages`)).rows[0];
  const perThousand = (bytes) => ((Number(bytes) / sizes.rows) * 1000) / 1024 / 1024;
  console.log(`\nStorage, ${sizes.rows} passages: one vector ${sizes.vector_bytes} bytes.`);
  console.log(`  per 1,000 passages: table ${perThousand(sizes.table_bytes).toFixed(2)} MB, HNSW index ${perThousand(sizes.hnsw_bytes).toFixed(2)} MB, other indexes ${perThousand(sizes.other_index_bytes).toFixed(2)} MB`);
} finally {
  await client?.end().catch(() => {});
  await neon("DELETE", `/branches/${branchId}`);
  console.log(`\nThrowaway branch ${name} deleted.`);
}
