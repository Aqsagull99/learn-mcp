// A trial, not a tool: search by words beside search by meaning for products
// (book lesson 19.15). It answers one question: would find_products find more
// if it also searched by words (hybrid search)? Hybrid is added only if it does.
//
// Usage: node scripts/try-search-by-words.mjs [.secrets.db-dev] [orgId]
//
// For each question in evals/product-codes.json it ranks the company's products
// three ways and reports whether an expected product is first, and in the top three:
//   meaning  the tool's own SQL (src/search-sql.ts), bge-m3, nearest first
//   words    Postgres full-text search (SEARCH_PRODUCT_WORDS_SQL): name and description
//            against any of the question's words, ranked by ts_rank
//   hybrid   both, merged as find_products does (fuseProducts in retrieval-lib.mjs)
// Each is scored as the tool would answer, with the product threshold.
// It runs as the connector role in a read-only transaction with the company
// set, like the Worker, so row-level security applies.

import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import pg from "pg";
import { SEARCH_PRODUCT_WORDS_SQL, SEARCH_PRODUCTS_SQL } from "../src/search-sql.ts";
import { fuseProducts, keepAbove, PRODUCT_THRESHOLDS, toVectorLiteral } from "./retrieval-lib.mjs";
import { embedTexts } from "./workers-ai-rest.mjs";

const [envFile = ".secrets.db-dev", orgId = "org_demo"] = process.argv.slice(2);
const { questions } = JSON.parse(readFileSync("evals/product-codes.json", "utf8"));
const url = parseEnv(readFileSync(envFile, "utf8")).CONNECTOR_DATABASE_URL;


// Scores one way of answering, as the tool would answer: a question is right when an
// expected product is in the top three, and an off-topic question when nothing comes back.
const isRight = (q, answer) =>
  q.expected === "abstain" ? answer.abstained : answer.products.slice(0, 3).some((p) => q.expected.includes(p.product_id));

const { model, vectors } = await embedTexts(questions.map((q) => q.question));
const client = new pg.Client({ connectionString: url });
await client.connect();
const rows = {};
try {
  await client.query("begin read only");
  await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
  for (const [i, q] of questions.entries()) {
    rows[q.id] = {
      meaning: (await client.query(SEARCH_PRODUCTS_SQL, [orgId, toVectorLiteral(vectors[i]), model, 10])).rows,
      words: (await client.query(SEARCH_PRODUCT_WORDS_SQL, [orgId, q.question, 10])).rows,
    };
  }
  await client.query("rollback");
} finally {
  await client.end();
}

const ways = {
  meaning: (q, t) => {
    const kept = keepAbove(rows[q.id].meaning, t);
    return { abstained: kept.abstained, products: kept.passages };
  },
  words: (q) => ({ abstained: rows[q.id].words.length === 0, products: rows[q.id].words }),
  hybrid: (q, t) => fuseProducts(rows[q.id].meaning, rows[q.id].words, t, 5),
};

const threshold = PRODUCT_THRESHOLDS[model];
console.log(`Model ${model}, product threshold ${threshold}`);
for (const q of questions) {
  console.log(`
${q.id}: "${q.question}"  expected ${q.expected === "abstain" ? "abstain" : `product ${q.expected.join(" or ")}`}`);
  console.log(`  meaning scores: ${rows[q.id].meaning.slice(0, 3).map((r) => `${r.name} ${r.similarity.toFixed(3)}`).join(", ")}`);
  for (const [way, answer] of Object.entries(ways)) {
    const a = answer(q, threshold);
    console.log(`  ${way.padEnd(8)} ${isRight(q, a) ? "right" : "WRONG"}  ${a.products.slice(0, 3).map((p) => p.name).join(", ") || "(abstains)"}`);
  }
}

console.log(`
Right out of ${questions.length}, by threshold (meaning / words / hybrid):`);
for (let t = 0.4; t <= 0.701; t += 0.05) {
  const tt = Number(t.toFixed(2));
  const counts = Object.values(ways).map((answer) => questions.filter((q) => isRight(q, answer(q, tt))).length);
  console.log(`  ${tt.toFixed(2)}: ${counts.join(" / ")}`);
}
