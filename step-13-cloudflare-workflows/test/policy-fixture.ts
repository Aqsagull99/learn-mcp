import type { Client } from "pg";
import { splitDocument, TEST_MODEL, testEmbed, toVectorLiteral } from "../scripts/retrieval-lib.mjs";
import acmeCredit from "../policies/acme/credit-terms.md?raw";
import acmeDiscounts from "../policies/acme/discounts.md?raw";
import acmeReturns from "../policies/acme/returns.md?raw";
import sharedCredit from "../policies/shared/credit-terms.md?raw";
import sharedDiscounts from "../policies/shared/discounts.md?raw";
import sharedReturns from "../policies/shared/returns.md?raw";
import { asDedicatedOwnerFor, asOwnerFor } from "./test-env";

// Policies and product descriptions for a test company, loaded the way
// npm run embed loads them (one passage per rule, the same splitter), but with
// the test embedder, so tests need no network.

export const POLICY_SETS = {
  shared: { discounts: sharedDiscounts, returns: sharedReturns, "credit-terms": sharedCredit },
  acme: { discounts: acmeDiscounts, returns: acmeReturns, "credit-terms": acmeCredit },
} as const;

type Where = "shared" | "dedicated";
const ownerFor = (where: Where): ((orgId: string, work: (client: Client) => Promise<void>) => Promise<void>) =>
  where === "shared" ? asOwnerFor : asDedicatedOwnerFor;

/** Loads documents (id → text) for a company, as that company, with the test embedder. */
export async function loadDocuments(orgId: string, documents: Record<string, string>, where: Where = "shared", model: string = TEST_MODEL) {
  await ownerFor(where)(orgId, async (client) => {
    for (const [documentId, text] of Object.entries(documents)) {
      const { title, passages } = splitDocument(text);
      await client.query("insert into policy_documents (org_id, document_id, title, updated_by) values ($1, $2, $3, 'test')", [orgId, documentId, title]);
      for (const p of passages) {
        await client.query(
          `insert into policy_passages (org_id, document_id, line, content, embedding, embedding_model)
           values ($1, $2, $3, $4, $5::vector, $6)`,
          [orgId, documentId, p.line, p.content, toVectorLiteral(testEmbed(p.content)), model],
        );
      }
    }
  });
}

/** Loads one of the policy sets in policies/ for a company. */
export const loadPolicySet = (orgId: string, set: keyof typeof POLICY_SETS, where: Where = "shared") =>
  loadDocuments(orgId, POLICY_SETS[set], where);

/** Gives existing products (product_id → description) a description and its test embedding. */
export async function describeProducts(orgId: string, descriptions: Record<number, string>, where: Where = "shared") {
  await ownerFor(where)(orgId, async (client) => {
    for (const [productId, description] of Object.entries(descriptions)) {
      await client.query(
        `update products set description = $3, description_embedding = $4::vector, description_embedding_model = $5
         where org_id = $1 and product_id = $2`,
        [orgId, Number(productId), description, toVectorLiteral(testEmbed(description)), TEST_MODEL],
      );
    }
  });
}
