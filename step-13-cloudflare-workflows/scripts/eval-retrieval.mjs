// Runs the retrieval question set (evals/retrieval.json) against real data
// with the real model, and reports the two numbers the book asks for:
//   found in the top three   answerable questions whose answering passage is in the top three
//   abstained correctly      off-topic questions where the search returned nothing
// It also sweeps the threshold, to show where it can sit (book lesson 19.16).
//
// Usage:
//   npm run eval:retrieval                                    dev branch, org_demo in both databases
//   npm run eval:retrieval -- .secrets.db-dev <sharedOrgId> <acmeOrgId>
//
// Load the policies first with npm run embed (shared set into the shared
// company, acme set into the enterprise company with the ACME suffix).
//
// It runs the tools' own SQL (src/search-sql.ts) as the connector role, the
// way the Worker does: a read-only transaction with the company set, so row-level
// security applies. Questions are embedded with bge-m3 through the REST API
// (.secrets.workers-ai). EMBEDDINGS=test in front uses the test embedder.

import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import pg from "pg";
import { SEARCH_PASSAGES_SQL } from "../src/search-sql.ts";
import { keepAbove, scoreRetrieval, THRESHOLDS, toVectorLiteral } from "./retrieval-lib.mjs";
import { embedTexts } from "./workers-ai-rest.mjs";

const [envFile = ".secrets.db-dev", sharedOrg = "org_demo", acmeOrg = "org_demo"] = process.argv.slice(2);
for (const id of [sharedOrg, acmeOrg]) {
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(id)) {
    console.error(`"${id}" is not a company id. Usage: npm run eval:retrieval -- .secrets.db-dev <sharedOrgId> <acmeOrgId>`);
    process.exit(1);
  }
}

const { questions } = JSON.parse(readFileSync("evals/retrieval.json", "utf8"));
const secrets = parseEnv(readFileSync(envFile, "utf8"));
// Which database and company each policy set lives in.
const where = {
  shared: { url: secrets.CONNECTOR_DATABASE_URL, orgId: sharedOrg },
  acme: { url: secrets.CONNECTOR_DATABASE_URL_ACME, orgId: acmeOrg },
};
for (const [set, { url }] of Object.entries(where)) {
  if (!url) {
    console.error(`The connector URL for the ${set} set is missing in ${envFile} (CONNECTOR_DATABASE_URL${set === "acme" ? "_ACME" : ""}).`);
    process.exit(1);
  }
}

// 1. Embed every question in one go.
const { model, vectors } = await embedTexts(questions.map((q) => q.question));
const threshold = THRESHOLDS[model];

// 2. The top three for each question, with no threshold yet, so the sweep can try them all.
const raw = {};
for (const [set, { url, orgId }] of Object.entries(where)) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("begin read only");
    await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    for (const [i, q] of questions.entries()) {
      if (q.set !== set) continue;
      raw[q.id] = (await client.query(SEARCH_PASSAGES_SQL, [orgId, toVectorLiteral(vectors[i]), model])).rows;
    }
    await client.query("rollback");
  } finally {
    await client.end();
  }
}
if (Object.values(raw).every((rows) => rows.length === 0)) {
  console.error(`No passages of ${model} found. Load them first: npm run embed -- <orgId> <set> ...`);
  process.exit(1);
}

const scoreAt = (t) => scoreRetrieval(questions, Object.fromEntries(Object.entries(raw).map(([id, rows]) => [id, keepAbove(rows, t)])));
const show = (row) => `${row.document_id}:${row.line} ${row.similarity.toFixed(3)}`;

// 3. Each question at the current threshold.
const now = scoreAt(threshold);
console.log(`Model ${model}, threshold ${threshold}\n`);
for (const q of questions) {
  const ok = now.results.find((r) => r.id === q.id).ok;
  const expected = q.expected === "abstain" ? "abstain" : q.expected.map((e) => `${e.document_id}:${e.line}`).join(" or ");
  console.log(`${ok ? "PASS" : "MISS"}  ${q.id.padEnd(26)} expected ${expected.padEnd(34)} top three: ${raw[q.id].map(show).join(", ")}`);
}
console.log(`\nFound in the top three: ${now.found}/${now.answerable}`);
console.log(`Abstained correctly:    ${now.abstained}/${now.offTopic}`);

// 4. The sweep: which thresholds keep both numbers at their best.
const best = { found: 0, abstained: 0 };
const sweep = [];
for (let t = 0.2; t <= 0.9001; t += 0.01) {
  const s = scoreAt(Number(t.toFixed(2)));
  sweep.push({ t: Number(t.toFixed(2)), found: s.found, abstained: s.abstained });
}
best.found = Math.max(...sweep.map((s) => s.found));
const good = sweep.filter((s) => s.found === best.found && s.abstained === Math.max(...sweep.filter((x) => x.found === best.found).map((x) => x.abstained)));
console.log("\nThreshold sweep (found / abstained):");
console.log(sweep.filter((s) => Math.round(s.t * 100) % 5 === 0).map((s) => `${s.t.toFixed(2)}: ${s.found}/${s.abstained}`).join("   "));
console.log(`Best both: ${good[0].found}/${now.answerable} found and ${good[0].abstained}/${now.offTopic} abstained, from ${good[0].t.toFixed(2)} to ${good.at(-1).t.toFixed(2)}.`);

// The margin: the closest off-topic question against the weakest answer the search must keep.
const offTop = Math.max(...questions.filter((q) => q.expected === "abstain").map((q) => raw[q.id][0]?.similarity ?? 0));
const weakest = Math.min(
  ...questions
    .filter((q) => q.expected !== "abstain")
    .map((q) => raw[q.id].find((row) => q.expected.some((e) => e.document_id === row.document_id && e.line === row.line))?.similarity)
    .filter((s) => s !== undefined),
);
console.log(`Highest off-topic score ${offTop.toFixed(3)}; lowest score of an expected passage in the top three ${weakest.toFixed(3)}.`);

// 5. The gate: the numbers must not drop below the baseline for this model.
const baseline = JSON.parse(readFileSync("evals/baseline.json", "utf8"))[model];
if (!baseline) {
  console.log(`\nNo baseline for ${model} in evals/baseline.json.`);
} else if (now.found < baseline.found || now.abstained < baseline.abstained) {
  console.error(`\nFAIL: below the baseline (${baseline.found}/${baseline.answerable} found, ${baseline.abstained}/${baseline.offTopic} abstained).`);
  process.exitCode = 1;
} else {
  console.log(`\nAt or above the baseline (${baseline.found}/${baseline.answerable} found, ${baseline.abstained}/${baseline.offTopic} abstained).`);
}
