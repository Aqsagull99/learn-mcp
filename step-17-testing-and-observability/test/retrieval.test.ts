// The retrieval question set as a CI gate (book lesson 19.16). Every question
// in evals/retrieval.json goes through search_sales_policy, end to end through
// /mcp, with the test embedder, and the two numbers must not drop below the
// test embedder's baseline in evals/baseline.json. The same scoring code runs
// in npm run eval:retrieval with the real model.
//
// The "shared" set is loaded into a shared-tier company and the "acme" set
// into an enterprise company in its own database, as in production.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import baselineText from "../evals/baseline.json?raw";
import questionsText from "../evals/retrieval.json?raw";
import { type RetrievalQuestion, scoreRetrieval, TEST_MODEL, THRESHOLDS } from "../scripts/retrieval-lib.mjs";
import { callTool, companyOf, connect, signUp } from "./oauth";
import { loadPolicySet } from "./policy-fixture";

const { questions } = JSON.parse(questionsText) as { questions: RetrievalQuestion[] };
const baseline = (JSON.parse(baselineText) as Record<string, { found: number; abstained: number; threshold: number }>)[TEST_MODEL];

const tokens: Record<string, string> = {};

beforeAll(async () => {
  const [shared, acme] = await Promise.all([signUp("retrieval-shared"), signUp("retrieval-acme")]);
  const [sharedOrg, acmeOrg] = await Promise.all([companyOf(shared.userId), companyOf(acme.userId)]);
  await env.DB.prepare(`insert into "tenants" ("org_id", "tier", "database_binding") values (?, 'enterprise', 'HYPERDRIVE_ACME')`)
    .bind(acmeOrg)
    .run();
  await loadPolicySet(sharedOrg, "shared");
  await loadPolicySet(acmeOrg, "acme", "dedicated");
  [tokens.shared, tokens.acme] = await Promise.all([connect(shared.cookie), connect(acme.cookie)]);
});

describe("the retrieval question set", () => {
  it("has at least six questions per company: answerable ones and exactly one off-topic", () => {
    for (const set of ["shared", "acme"]) {
      const mine = questions.filter((q) => q.set === set);
      expect(mine.length).toBeGreaterThanOrEqual(6);
      expect(mine.filter((q) => q.expected === "abstain")).toHaveLength(1);
    }
    expect(new Set(questions.map((q) => q.id)).size).toBe(questions.length);
  });

  it("does not drop below the baseline: found in the top three, and abstained correctly", async () => {
    const answers: Record<string, { abstained: boolean; passages: { document_id: string; line: number }[] }> = {};
    for (const q of questions) {
      const result = await callTool(tokens[q.set], "search_sales_policy", { question: q.question });
      expect(result.isError, `${q.id}: ${result.content?.[0]?.text}`).toBeFalsy();
      expect(result.structuredContent.threshold).toBe(THRESHOLDS[TEST_MODEL]);
      answers[q.id] = result.structuredContent;
    }
    const score = scoreRetrieval(questions, answers);
    const missed = score.results.filter((r) => !r.ok).map((r) => r.id);
    console.log(`Retrieval (test embedder): ${score.found}/${score.answerable} found, ${score.abstained}/${score.offTopic} abstained; missed: ${missed.join(", ") || "none"}`);

    expect(baseline.threshold, "evals/baseline.json was measured at another threshold").toBe(THRESHOLDS[TEST_MODEL]);
    expect(score.found, `found in the top three; missed ${missed.join(", ")}`).toBeGreaterThanOrEqual(baseline.found);
    expect(score.abstained, "abstained correctly").toBeGreaterThanOrEqual(baseline.abstained);
  }, 60_000);
});
