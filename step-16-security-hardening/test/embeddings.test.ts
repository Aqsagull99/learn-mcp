// Embeddings and passages, without a database or a network:
//   - embed() gives 1,024 numbers per text and fails loudly otherwise;
//   - the test embedder is deterministic and behaves like a (very small) meaning search;
//   - the policy documents split into one passage per rule, at their real line numbers.
import { describe, expect, it } from "vitest";
import { checkVectors, DIMENSIONS, splitDocument, TEST_MODEL, testEmbed } from "../scripts/retrieval-lib.mjs";
import { embed, embeddingModel, threshold } from "../src/embeddings";
import acmeCredit from "../policies/acme/credit-terms.md?raw";
import acmeDiscounts from "../policies/acme/discounts.md?raw";
import acmeReturns from "../policies/acme/returns.md?raw";
import sharedCredit from "../policies/shared/credit-terms.md?raw";
import sharedDiscounts from "../policies/shared/discounts.md?raw";
import sharedReturns from "../policies/shared/returns.md?raw";

const similarity = (a: number[], b: number[]) => a.reduce((sum, n, i) => sum + n * b[i], 0); // both have length 1

describe("embed()", () => {
  it("uses the test embedder in tests, never the network", async () => {
    expect(embeddingModel()).toBe(TEST_MODEL);
    expect(threshold()).toBe(0.3);
    const { model, vectors } = await embed(["Can I give 20% off?", "What is the returns rule?"]);
    expect(model).toBe(TEST_MODEL);
    expect(vectors).toHaveLength(2);
    for (const v of vectors) expect(v).toHaveLength(DIMENSIONS);
  });

  it("gives the same numbers for the same text every time", () => {
    expect(testEmbed("Refunds for opened goods")).toEqual(testEmbed("Refunds for opened goods"));
  });
});

describe("checkVectors()", () => {
  const good = () => new Array(DIMENSIONS).fill(0.1);

  it("accepts one vector of 1,024 numbers per text", () => {
    expect(checkVectors([good(), good()], 2)).toHaveLength(2);
  });

  it("refuses a vector of any other length", () => {
    expect(() => checkVectors([new Array(1023).fill(0.1)], 1)).toThrow("has 1023 numbers, not 1024");
    expect(() => checkVectors([new Array(1536).fill(0.1)], 1)).toThrow("has 1536 numbers, not 1024");
  });

  it("refuses a missing vector, a missing list and a number that isn't one", () => {
    expect(() => checkVectors([good()], 2)).toThrow("1 vector(s) for 2 text(s)");
    expect(() => checkVectors(undefined, 1)).toThrow("no list of vectors");
    const bad = good();
    bad[7] = Number.NaN;
    expect(() => checkVectors([bad], 1)).toThrow("finite number");
  });
});

describe("the test embedder", () => {
  const discount = testEmbed("No discount may be more than 15% of the list price, whoever approves it.");
  const refund = testEmbed("Refunds are given as a credit note against the customer's next order, never in cash.");

  it("puts a question near the rule with the same meaning, even in other words", () => {
    const question = testEmbed("Can a client get money back?");
    expect(similarity(question, refund)).toBeGreaterThan(similarity(question, discount));
    expect(similarity(testEmbed("What is the highest discount allowed?"), discount)).toBeGreaterThanOrEqual(0.3);
  });

  it("puts an off-topic question below the threshold", () => {
    const question = testEmbed("What is the office wifi password?");
    expect(Math.max(similarity(question, discount), similarity(question, refund))).toBeLessThan(0.3);
  });

  it("gives an empty text a valid direction instead of zeros", () => {
    expect(Math.hypot(...testEmbed("the and of"))).toBeCloseTo(1);
  });
});

describe("splitDocument()", () => {
  it("makes one passage per rule, at its real line number", () => {
    const { title, passages } = splitDocument(sharedDiscounts);
    expect(title).toBe("Discounts");
    expect(passages.map((p) => p.line)).toEqual([4, 5, 6, 7, 8, 9]);
    expect(passages[2].content).toBe("No discount may be more than 15% of the list price, whoever approves it.");
  });

  it("splits every policy document of both companies", () => {
    for (const text of [sharedDiscounts, sharedReturns, sharedCredit, acmeDiscounts, acmeReturns, acmeCredit]) {
      const { passages } = splitDocument(text);
      expect(passages.length).toBeGreaterThanOrEqual(5);
    }
  });

  it("gives the two companies different discount limits", () => {
    expect(splitDocument(sharedDiscounts).passages[2].content).toContain("15%");
    expect(splitDocument(acmeDiscounts).passages[2].content).toContain("10%");
  });

  it("refuses a document without a title, without rules, or with text between rules", () => {
    expect(() => splitDocument("1. A rule")).toThrow("title");
    expect(() => splitDocument("# Title\nJust some text.")).toThrow("no numbered rules");
    expect(() => splitDocument("# Title\n\n1. A rule\nmore of it\n2. Next")).toThrow("Line 4 is not a numbered rule");
  });

  it("refuses a document that is too large", () => {
    expect(() => splitDocument(`# Big\n${"1. x\n".repeat(5000)}`)).toThrow("the limit is 20000");
  });
});
