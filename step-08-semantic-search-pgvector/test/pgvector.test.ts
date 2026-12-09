// pgvector and the policy tables (migration 0010), on both kinds of tenant
// database: the shared one and the enterprise company's dedicated one.
//
// What it proves before any search tool exists:
//   - the extension is installed in each database, and the column takes exactly 1,024 numbers;
//   - the connector role can use the <=> operator (migration 0007 took EXECUTE on
//     new functions away from PUBLIC, so 0010 must give these back);
//   - row-level security keeps each company's passages to itself, for the connector too;
//   - the demo company's products have their descriptions.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Client } from "pg";
import { withClient } from "../src/db";
import { inTenantTransaction } from "../src/tenant";
import { connectorUrl, dedicatedOwnerUrl, ownerUrl } from "./test-env";

const dedicatedConnectorUrl = env.HYPERDRIVE_ACME.connectionString;

/** A vector of 1,024 numbers as pgvector text, such as "[1,0,0,...]": `hot` is the index set to 1. */
const unit = (hot: number, size = 1024) => `[${Array.from({ length: size }, (_, i) => (i === hot ? 1 : 0)).join(",")}]`;

const company = () => `org_vec_${crypto.randomUUID().slice(0, 8)}`;

/** One document with one passage for a company, written as the owner under that company's policy. */
async function addPassage(url: string, orgId: string, hot: number) {
  await inTenantTransaction(orgId, url, async (client) => {
    await client.query(`insert into policy_documents (org_id, document_id, title, updated_by) values ($1, 'discounts', 'Discounts', 'test')`, [orgId]);
    await client.query(
      `insert into policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       values ($1, 'discounts', 5, $2, $3::vector, 'test')`,
      [orgId, `Rule of ${orgId}`, unit(hot)],
    );
  });
}

/** Runs one statement inside a savepoint: "ok", or Postgres's error message. */
async function attempt(client: Client, sql: string, values: unknown[] = []): Promise<string> {
  await client.query("savepoint attempt");
  try {
    await client.query(sql, values);
    await client.query("release savepoint attempt");
    return "ok";
  } catch (error) {
    await client.query("rollback to savepoint attempt");
    return (error as Error).message;
  }
}

describe.each([
  { tier: "shared", owner: () => ownerUrl, connector: () => connectorUrl },
  { tier: "dedicated", owner: () => dedicatedOwnerUrl, connector: () => dedicatedConnectorUrl },
])("pgvector on the $tier database", ({ owner, connector }) => {
  it("has the vector extension installed", async () => {
    const version = await withClient(owner(), async (client) =>
      (await client.query<{ v: string }>("select extversion as v from pg_extension where extname = 'vector'")).rows[0]?.v,
    );
    expect(version).toMatch(/^\d+\.\d+/);
  });

  it("takes exactly 1,024 numbers in an embedding", async () => {
    const orgId = company();
    // The failing insert rolls the whole transaction back, so nothing of this test stays.
    const result = await inTenantTransaction(orgId, owner(), async (client) => {
      await client.query(`insert into policy_documents (org_id, document_id, title, updated_by) values ($1, 'returns', 'Returns', 'test')`, [orgId]);
      await client.query(
        `insert into policy_passages (org_id, document_id, line, content, embedding, embedding_model) values ($1, 'returns', 1, 'x', $2::vector, 'test')`,
        [orgId, unit(0, 1023)],
      );
      return "inserted";
    }).catch((error: Error) => error.message);
    expect(result).toContain("expected 1024 dimensions");
  });

  it("lets the connector search by cosine distance, and only in its own company's passages", async () => {
    const mine = company();
    const theirs = company();
    await addPassage(owner(), mine, 0);
    await addPassage(owner(), theirs, 1);

    const result = await inTenantTransaction(mine, connector(), async (client) => {
      // Deliberately no org_id filter: row-level security alone must hide the other company.
      const { rows } = await client.query<{ org_id: string; similarity: number }>(
        `select org_id, 1 - (embedding <=> $1::vector) as similarity
         from policy_passages order by embedding <=> $1::vector limit 3`,
        [unit(0)],
      );
      const write = await attempt(
        client,
        `insert into policy_documents (org_id, document_id, title, updated_by) values ($1, 'stolen', 'Stolen', 'test')`,
        [theirs],
      );
      return { rows, write };
    }, { readOnly: false });

    expect(result.rows).toEqual([{ org_id: mine, similarity: 1 }]);
    expect(result.write).toContain("row-level security");
  });

  it("deletes a document's passages with the document", async () => {
    const orgId = company();
    await addPassage(owner(), orgId, 2);
    const left = await inTenantTransaction(orgId, connector(), async (client) => {
      await client.query("delete from policy_documents where document_id = 'discounts'");
      return (await client.query<{ n: number }>("select count(*)::int as n from policy_passages")).rows[0].n;
    });
    expect(left).toBe(0);
  });
});

describe("product descriptions", () => {
  it("gives every demo product a description, and no embedding until npm run embed", async () => {
    const rows = await inTenantTransaction("org_demo", ownerUrl, async (client) =>
      (
        await client.query<{ described: number; total: number; embedded: number }>(
          // The owner role skips row-level security on Neon, so this filter is the only one here.
          `select count(description)::int as described, count(*)::int as total, count(description_embedding)::int as embedded
           from products where org_id = 'org_demo'`,
        )
      ).rows[0],
    );
    expect(rows).toEqual({ described: 15, total: 15, embedded: 0 });
  });

  it("refuses an embedding without the name of its model", async () => {
    const message = await inTenantTransaction("org_demo", ownerUrl, (client) =>
      client.query(`update products set description_embedding = $1::vector where product_id = 1`, [unit(0)]),
    ).catch((error: Error) => error.message);
    expect(message).toContain("products_embedding_has_model");
  });
});

describe("migration 0011: search indexes", () => {
  it.each([
    ["shared", connectorUrl],
    ["dedicated", dedicatedConnectorUrl],
  ])("gives the connector iterative HNSW scans, so a company filter can't empty the result (%s)", async (_where, url) => {
    await withClient(url, async (client: Client) => {
      // The setting is pgvector's, so it shows once the extension is loaded in the session.
      await client.query("select '[1]'::vector");
      const { rows } = await client.query<{ value: string }>("select current_setting('hnsw.iterative_scan') as value");
      expect(rows[0].value).toBe("strict_order");
    });
  });

  it.each([
    ["shared", ownerUrl],
    ["dedicated", dedicatedOwnerUrl],
  ])("has the product vector and words indexes (%s)", async (_where, url) => {
    await withClient(url, async (client: Client) => {
      const { rows } = await client.query<{ indexname: string }>(
        "select indexname from pg_indexes where tablename = 'products' and indexname in ('products_description_embedding_idx', 'products_words_idx') order by 1",
      );
      expect(rows.map((r) => r.indexname)).toEqual(["products_description_embedding_idx", "products_words_idx"]);
    });
  });
});
