// Loads a set of policy documents into one company, one passage per rule, with
// embeddings, and embeds that company's product descriptions.
//
// Usage:
//   npm run embed -- <orgId> <set>                          dev branch (.secrets.db-dev), shared database
//   npm run embed -- <orgId> <set> .secrets.db-prod         production branch
//   npm run embed -- <orgId> <set> .secrets.db-prod ACME    an enterprise company's dedicated database
//
//   <set> is a folder in policies/, such as "shared" or "acme".
//   EMBEDDINGS=test in front uses the test embedder: no network, no token.
//
// Each document in the set replaces the company's earlier version of the same
// document (same file name), in one transaction: all of the set or none of it.
// Documents the company has under other names (added by an admin) are left alone.
// Running it again is safe: it gives the same result, and it is how the
// passages are re-embedded after a model change.
//
// Like the seed script, it runs as the owner role and still sets the company
// in the transaction, so it writes as that company, exactly like the Worker.
// Find a company id with who_am_i. No MCP tool ever takes one as input.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import pg from "pg";
import { DOCUMENT_ID, splitDocument, toVectorLiteral } from "./retrieval-lib.mjs";
import { embedTexts } from "./workers-ai-rest.mjs";

const [orgId, set, envFile = ".secrets.db-dev", databaseName] = process.argv.slice(2);

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!orgId || !/^[A-Za-z0-9_-]{6,64}$/.test(orgId)) fail("Give the company id (from who_am_i), for example: npm run embed -- AbC123xyz shared");
if (!set || !/^[a-z0-9-]+$/.test(set)) fail("Give the policy set, a folder in policies/, for example: npm run embed -- AbC123xyz shared");
const folder = path.join("policies", set);
if (!existsSync(folder)) fail(`${folder} not found.`);
if (!existsSync(envFile)) fail(`${envFile} not found.`);
if (databaseName !== undefined && !/^[A-Z0-9_]+$/.test(databaseName)) {
  fail("The database name is the suffix of OWNER_DATABASE_URL_<NAME>, for example ACME.");
}
const variable = databaseName ? `OWNER_DATABASE_URL_${databaseName}` : "OWNER_DATABASE_URL";
const connectionString = parseEnv(readFileSync(envFile, "utf8"))[variable];
if (!connectionString) fail(`${variable} is missing in ${envFile}.`);

// 1. Read and split every document before touching the database, so a bad file stops the run early.
const documents = readdirSync(folder)
  .filter((name) => name.endsWith(".md"))
  .sort()
  .map((name) => {
    const documentId = name.slice(0, -3);
    if (!DOCUMENT_ID.test(documentId)) fail(`${name}: file names must be lower case letters, digits and hyphens, such as credit-terms.md.`);
    try {
      return { documentId, ...splitDocument(readFileSync(path.join(folder, name), "utf8")) };
    } catch (error) {
      fail(`${path.join(folder, name)}: ${error.message}`);
    }
  });
if (documents.length === 0) fail(`${folder} has no .md documents.`);

const actAs = (client, company) => client.query("select set_config('app.tenant_id', $1, true)", [company]);

const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
await client.connect();

try {
  // 2. The company's product descriptions, read as the company.
  await client.query("begin read only");
  await actAs(client, orgId);
  const { rows: products } = await client.query(
    "select product_id, description from products where org_id = $1 and description is not null order by product_id",
    [orgId],
  );
  await client.query("commit");

  // 3. Embed everything before the write transaction opens, so the transaction stays short.
  const passages = documents.flatMap((d) => d.passages.map((p) => ({ documentId: d.documentId, ...p })));
  const texts = [...passages.map((p) => p.content), ...products.map((p) => p.description)];
  const { model, vectors } = await embedTexts(texts);
  console.log(`Embedded ${passages.length} passage(s) and ${products.length} product description(s) with ${model}.`);

  // 4. Write, as the company, all or nothing.
  await client.query("begin");
  await actAs(client, orgId);
  for (const document of documents) {
    // Deleting the document deletes its passages too (on delete cascade).
    const { rowCount: replaced } = await client.query("delete from policy_documents where org_id = $1 and document_id = $2", [
      orgId,
      document.documentId,
    ]);
    await client.query(
      "insert into policy_documents (org_id, document_id, title, updated_by) values ($1, $2, $3, 'embed-script')",
      [orgId, document.documentId, document.title],
    );
    console.log(`${document.documentId}: ${document.passages.length} rule(s)${replaced ? ", replacing the earlier version" : ""}`);
  }
  for (const [i, passage] of passages.entries()) {
    await client.query(
      `insert into policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       values ($1, $2, $3, $4, $5::vector, $6)`,
      [orgId, passage.documentId, passage.line, passage.content, toVectorLiteral(vectors[i]), model],
    );
  }
  for (const [i, product] of products.entries()) {
    await client.query(
      `update products set description_embedding = $3::vector, description_embedding_model = $4
       where org_id = $1 and product_id = $2`,
      [orgId, product.product_id, toVectorLiteral(vectors[passages.length + i]), model],
    );
  }
  await client.query("commit");
  console.log(`Done. Company ${orgId} has ${documents.length} document(s) from policies/${set} in ${databaseName ?? "the shared database"}.`);
  if (products.length === 0) console.log("It has no described products yet: seed it first (npm run db:seed-mine), then run this again.");
} catch (error) {
  await client.query("rollback").catch(() => {});
  console.error(`Nothing was loaded: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
