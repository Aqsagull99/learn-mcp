// search_sales_policy and find_products, end to end through /mcp, with the
// test embedder (EMBEDDINGS=test), on the run's own Neon branch.
//
// Three companies:
//   S1  shared tier, the "shared" policy set (discount limit 15%)
//   S2  shared tier, the "acme" policy set (discount limit 10%), in the SAME database as S1
//   E   enterprise tier, the "acme" set in its own database (HYPERDRIVE_ACME)
// Both shared companies use the same document ids (discounts, returns,
// credit-terms), so only the company can tell their passages apart: the hardest
// case for a filter. Each passage is checked against the asker's own rules.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { LIMITS, REAL_MODEL, splitDocument } from "../scripts/retrieval-lib.mjs";
import { seedSales } from "./fixture";
import { callTool, companyOf, connect, signUp } from "./oauth";
import { describeProducts, loadDocuments, loadPolicySet, POLICY_SETS } from "./policy-fixture";
import { asOwnerFor } from "./test-env";

interface Passage {
  document_id: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

/** Every rule of a policy set, as "document:line content", to check a passage really is the company's own. */
const rulesOf = (set: keyof typeof POLICY_SETS) =>
  new Set(
    Object.entries(POLICY_SETS[set]).flatMap(([documentId, text]) =>
      splitDocument(text).passages.map((p) => `${documentId}:${p.line} ${p.content}`),
    ),
  );
const SHARED_RULES = rulesOf("shared");
const ACME_RULES = rulesOf("acme");
const key = (p: Passage) => `${p.document_id}:${p.line} ${p.content}`;

let s1 = "";
let s2 = "";
let e = "";
let empty = "";
let stale = "";

beforeAll(async () => {
  const [a, b, c, d, f] = await Promise.all(["policy-s1", "policy-s2", "policy-e", "policy-empty", "policy-stale"].map(signUp));
  const ids = await Promise.all([a, b, c].map((u) => companyOf(u.userId)));
  // E is an enterprise company with its own database.
  await env.DB.prepare(`insert into "tenants" ("org_id", "tier", "database_binding") values (?, 'enterprise', 'HYPERDRIVE_ACME')`)
    .bind(ids[2])
    .run();
  await loadPolicySet(ids[0], "shared");
  await loadPolicySet(ids[1], "acme");
  await loadPolicySet(ids[2], "acme", "dedicated");
  // Products for find_products: S1's described ones, S2's with a description another company would want.
  await seedSales(ids[0]);
  await describeProducts(ids[0], {
    1: "Green tea leaves in a 250g box, for a light, fresh cup",
    2: "Strong black tea leaves in a 950g jar, for doodh patti",
    3: "Salted potato crisps, a crunchy snack",
    4: "Chocolate cake for birthdays and guests",
  });
  await seedSales(ids[1]);
  await describeProducts(ids[1], { 3: "Frozen ice packs for keeping vaccines cold" });
  // A company whose passages came from another model: they must not be compared with the test embedder's question.
  const staleId = await companyOf(f.userId);
  await loadDocuments(staleId, { discounts: POLICY_SETS.shared.discounts }, "shared", REAL_MODEL);

  [s1, s2, e, empty, stale] = await Promise.all([a, b, c, d, f].map((u) => connect(u.cookie)));
});

const search = async (token: string, question: string) => {
  const result = await callTool(token, "search_sales_policy", { question });
  expect(result.isError, result.content?.[0]?.text).toBeFalsy();
  return result.structuredContent as { abstained: boolean; passages: Passage[]; threshold: number; message: string };
};

describe("search_sales_policy", () => {
  it("returns the company's own rules, with document, title, line and similarity", async () => {
    const answer = await search(s1, "How much discount can a salesperson give without asking?");
    expect(answer.abstained).toBe(false);
    expect(answer.passages.length).toBeGreaterThan(0);
    expect(answer.passages.length).toBeLessThanOrEqual(3);
    for (const p of answer.passages) {
      expect(SHARED_RULES.has(key(p)), key(p)).toBe(true);
      expect(["Discounts", "Returns", "Credit terms"]).toContain(p.title);
      expect(p.similarity).toBeGreaterThanOrEqual(answer.threshold);
    }
    // The nearest is the rule that answers it; the others may come from other documents.
    expect(answer.passages[0]).toMatchObject({ document_id: "discounts", title: "Discounts", line: 4 });
    // Nearest first.
    const scores = answer.passages.map((p) => p.similarity);
    expect(scores).toEqual([...scores].sort((x, y) => y - x));
    expect(answer.passages[0].content).toContain("up to 5%");
  });

  it("gives another company in the same database its own, different rule", async () => {
    const answer = await search(s2, "How much discount can a salesperson give without asking?");
    expect(answer.abstained).toBe(false);
    for (const p of answer.passages) expect(ACME_RULES.has(key(p)), key(p)).toBe(true);
    // Same document id and line as S1's answer, but this company's own rule.
    expect(answer.passages[0]).toMatchObject({ document_id: "discounts", line: 4 });
    expect(answer.passages[0].content).toContain("up to 3%");
  });

  it("never returns another company's passage, even for that passage's exact words", async () => {
    // Questions made of the other companies' own rules, word for word.
    const theirs = [...ACME_RULES].map((r) => r.slice(r.indexOf(" ") + 1));
    for (const question of theirs.slice(0, 6)) {
      const answer = await search(s1, question);
      for (const p of answer.passages) expect(SHARED_RULES.has(key(p)), `${question} → ${key(p)}`).toBe(true);
    }
    const mine = [...SHARED_RULES].map((r) => r.slice(r.indexOf(" ") + 1));
    for (const token of [s2, e]) {
      for (const question of mine.slice(0, 6)) {
        const answer = await search(token, question);
        for (const p of answer.passages) expect(ACME_RULES.has(key(p)), `${question} → ${key(p)}`).toBe(true);
      }
    }
  }, 60_000);

  it("searches an enterprise company's own database", async () => {
    const answer = await search(e, "Can we charge a restocking fee on returns?");
    expect(answer.abstained).toBe(false);
    for (const p of answer.passages) expect(ACME_RULES.has(key(p)), key(p)).toBe(true);
  });

  it("abstains below the threshold, with no passages and a message to say the policies don't cover it", async () => {
    const answer = await search(s1, "What is the office wifi password?");
    expect(answer).toMatchObject({ abstained: true, passages: [] });
    expect(answer.message).toContain("don't cover");
  });

  it("abstains, and says so, for a company with no documents", async () => {
    const answer = await search(empty, "What is the highest discount allowed?");
    expect(answer).toMatchObject({ abstained: true, passages: [] });
    expect(answer.message).toContain("no policy documents loaded yet");
  });

  it("never compares a question with passages from another model, and says how to fix it", async () => {
    const answer = await search(stale, "What is the highest discount allowed?");
    expect(answer).toMatchObject({ abstained: true, passages: [] });
    expect(answer.message).toContain(REAL_MODEL);
    expect(answer.message).toContain("npm run embed");
  });

  it("refuses a question that is too short or too long, and any company argument", async () => {
    for (const args of [{ question: "a" }, { question: "x".repeat(501) }, { question: "discount limit?", org_id: "someone-else" }]) {
      const result = await callTool(s1, "search_sales_policy", args);
      expect(result.isError, JSON.stringify(args).slice(0, 60)).toBe(true);
    }
  });
});

describe("find_products", () => {
  const find = async (token: string, description: string) => {
    const result = await callTool(token, "find_products", { description });
    expect(result.isError, result.content?.[0]?.text).toBeFalsy();
    return result.structuredContent as { abstained: boolean; products: { name: string; similarity: number }[]; message: string };
  };

  it("finds the company's product by what it is for", async () => {
    const answer = await find(s1, "a crunchy snack");
    expect(answer.abstained).toBe(false);
    expect(answer.products[0].name).toBe("Crisps");
  });

  it("abstains when nothing in the company's catalog fits, even if another company sells it", async () => {
    // S2 has "ice packs for keeping vaccines cold"; S1 must not see it, and has nothing like it.
    const answer = await find(s1, "something for keeping vaccines cold");
    expect(answer).toMatchObject({ abstained: true, products: [] });
    expect(answer.message).toContain("nothing for it");
    // Positive control: S2 does find its own.
    expect((await find(s2, "something for keeping vaccines cold")).products.map((p) => p.name)).toEqual(["Crisps"]);
  });

  it("finds a product by a size code, by words, where meaning can't tell numbers apart", async () => {
    const result = await callTool(s1, "find_products", { description: "Do we have the 950g one?" });
    expect(result.isError, result.content?.[0]?.text).toBeFalsy();
    const { products } = result.structuredContent as { products: { name: string; matched_by: string[] }[] };
    expect(products[0]).toMatchObject({ name: "Black Tea" });
    expect(products[0].matched_by).toContain("words");
    // Another company's product that matches the same words is never in the list.
    expect(products.every((p) => ["Green Tea", "Black Tea", "Crisps", "Cake"].includes(p.name))).toBe(true);
  });

  it("says so for a company whose products have no embeddings yet", async () => {
    const answer = await find(empty, "a crunchy snack");
    expect(answer).toMatchObject({ abstained: true, products: [] });
    expect(answer.message).toContain("npm run embed");
  });
});

describe("add_policy_document", () => {
  let admin = "";
  let adminOrg = "";
  let member = "";
  let memberOrg = "";

  /** The company's stored passages, as "document:line content", read as the company. */
  const storedPassages = async (orgId: string, documentId: string) => {
    let rows: string[] = [];
    await asOwnerFor(orgId, async (client) => {
      rows = (
        await client.query<{ p: string }>(
          "select document_id || ':' || line || ' ' || content as p from policy_passages where org_id = $1 and document_id = $2 order by line",
          [orgId, documentId],
        )
      ).rows.map((r) => r.p);
    });
    return rows;
  };

  beforeAll(async () => {
    const a = await signUp("policy-admin");
    const m = await signUp("policy-member");
    adminOrg = await companyOf(a.userId);
    memberOrg = await companyOf(m.userId);
    admin = await connect(a.cookie);
    member = await connect(m.cookie);
    // The role is read from D1 on every request, so this takes effect on the next call.
    await env.DB.prepare(`update "member" set "role" = 'member' where "userId" = ?`).bind(m.userId).run();
  });

  const WARRANTY = "# Warranty\nOwner: Service desk.\n\n1. Electrical items carry a 12 month warranty from delivery.\n2. The warranty does not cover damage from misuse.";

  it("adds a document, one passage per rule at its line, that the search can cite", async () => {
    const result = await callTool(admin, "add_policy_document", { document_id: "warranty", text: WARRANTY });
    expect(result.isError, result.content?.[0]?.text).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ document_id: "warranty", title: "Warranty", passages: 2, replaced: false, model: "test-lexicon-v1" });
    expect(await storedPassages(adminOrg, "warranty")).toEqual([
      "warranty:4 Electrical items carry a 12 month warranty from delivery.",
      "warranty:5 The warranty does not cover damage from misuse.",
    ]);

    const answer = await search(admin, "How long is the warranty on electrical items?");
    expect(answer.abstained).toBe(false);
    expect(answer.passages[0]).toMatchObject({ document_id: "warranty", title: "Warranty", line: 4 });
  });

  it("replaces the earlier version in full, and leaves other documents alone", async () => {
    const v1 = "# Discounts\n\n1. Up to 5% off without approval.\n2. Up to 12% off with approval.\n3. Never more than 12%.";
    const v2 = "# Discounts\n\n1. Up to 2% off without approval.\n2. Never more than 8%.";
    expect((await callTool(admin, "add_policy_document", { document_id: "discounts", text: v1 })).structuredContent.replaced).toBe(false);
    const second = await callTool(admin, "add_policy_document", { document_id: "discounts", text: v2 });
    expect(second.structuredContent).toMatchObject({ passages: 2, replaced: true });

    expect(await storedPassages(adminOrg, "discounts")).toEqual(["discounts:3 Up to 2% off without approval.", "discounts:4 Never more than 8%."]);
    // The old version's rules can't be found any more.
    const answer = await search(admin, "What is the most discount with approval?");
    for (const p of answer.passages) expect(p.content).not.toContain("12%");
    // Its other document is untouched, and so is another company's document with the same id.
    expect(await storedPassages(adminOrg, "warranty")).toHaveLength(2);
    expect((await search(s2, "How much discount can a salesperson give without asking?")).passages[0].content).toContain("up to 3%");
  });

  it("refuses a member, clearly, and stores nothing", async () => {
    const result = await callTool(member, "add_policy_document", { document_id: "warranty", text: WARRANTY });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("only company admins can add or replace policy documents");
    expect(await storedPassages(memberOrg, "warranty")).toEqual([]);
  });

  it("refuses a document that is too large, has too many rules, or isn't in the rule format, and keeps the old version", async () => {
    const cases: [string, string][] = [
      [`# Big\n\n1. ${"x".repeat(LIMITS.maxDocumentChars)}`, `the limit is ${LIMITS.maxDocumentChars}`],
      [`# Many\n\n${Array.from({ length: LIMITS.maxRules + 1 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n")}`, `the limit is ${LIMITS.maxRules}`],
      ["No title here\n1. A rule.", "title"],
      ["# Notes\nJust a paragraph, no numbered rules.", "no numbered rules"],
    ];
    for (const [text, says] of cases) {
      const result = await callTool(admin, "add_policy_document", { document_id: "warranty", text });
      expect(result.isError, says).toBe(true);
      expect(result.content[0].text).toContain("The document wasn't stored");
      expect(result.content[0].text).toContain(says);
    }
    expect(await storedPassages(adminOrg, "warranty")).toHaveLength(2);
  });

  it("refuses a bad document id and any company argument", async () => {
    for (const args of [
      { document_id: "Discounts 2027!", text: WARRANTY },
      { document_id: "warranty", text: WARRANTY, org_id: "someone-else" },
    ]) {
      expect((await callTool(admin, "add_policy_document", args)).isError).toBe(true);
    }
  });
});
