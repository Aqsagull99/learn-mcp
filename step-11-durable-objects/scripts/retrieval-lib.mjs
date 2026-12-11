// Search by meaning, the parts that need no Worker and no network, shared by
// the Worker (src/embeddings.ts), the tests and the scripts on your machine
// (npm run embed, npm run eval:retrieval), so all of them split, check and
// embed in exactly the same way. Types are in retrieval-lib.d.mts.

/** bge-m3 gives 1,024 numbers per text, and the vector(1024) columns expect exactly that. */
export const DIMENSIONS = 1024;

/** The real model, on Workers AI. */
export const REAL_MODEL = "@cf/baai/bge-m3";

/** The test embedder's name, stored on every row it makes, so its vectors are never compared with the real model's. */
export const TEST_MODEL = "test-lexicon-v1";

// ---------------------------------------------------------------------------
// Checking vectors

/**
 * Checks a model's output: one vector per text, each exactly 1,024 finite
 * numbers. Throws a clear error otherwise, so a wrong model, a changed API or
 * a truncated reply never reaches the database as a silently wrong vector.
 */
export function checkVectors(vectors, expectedCount) {
  if (!Array.isArray(vectors)) throw new Error("The embeddings model returned no list of vectors.");
  if (vectors.length !== expectedCount) {
    throw new Error(`The embeddings model returned ${vectors.length} vector(s) for ${expectedCount} text(s).`);
  }
  vectors.forEach((vector, i) => {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS) {
      throw new Error(
        `Embedding ${i + 1} has ${Array.isArray(vector) ? vector.length : "no"} numbers, not ${DIMENSIONS}. ` +
          "The model or its output changed: check the model name and the vector(1024) columns.",
      );
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`Embedding ${i + 1} contains something that isn't a finite number.`);
    }
  });
  return vectors;
}

/** A vector as pgvector's text form, "[0.1,0.2,...]", sent as a query parameter and cast with ::vector. */
export const toVectorLiteral = (vector) => `[${vector.join(",")}]`;

// ---------------------------------------------------------------------------
// The test embedder (not a model)

// A few words people use for the same thing, folded into one. This is what
// lets "money back" find a rule about refunds without a real model. It is a
// fixed list for tests, not an attempt to understand language.
const SAME_MEANING = {
  refund: "return", refunds: "return", refunded: "return", returning: "return", returned: "return", returns: "return",
  exchange: "return", money: "return",
  off: "discount", discounts: "discount", reduction: "discount", rebate: "discount", markdown: "discount", cheaper: "discount",
  percent: "%", percentage: "%",
  approve: "approval", approves: "approval", approved: "approval", permission: "approval", allowed: "approval", signoff: "approval",
  pay: "payment", paying: "payment", paid: "payment", payments: "payment", due: "payment",
  invoice: "invoice", invoices: "invoice", bill: "invoice", bills: "invoice",
  late: "overdue", overdue: "overdue",
  credit: "credit", account: "credit",
  damaged: "damage", broken: "damage", faulty: "damage", defective: "damage", damage: "damage",
  opened: "open", unsealed: "open", used: "open",
  new: "new", first: "new",
  po: "purchase", purchase: "purchase",
  limit: "limit", maximum: "limit", max: "limit", most: "limit", highest: "limit",
  days: "day", day: "day", week: "day", weeks: "day",
  customer: "customer", customers: "customer", client: "customer", clients: "customer", buyer: "customer",
  delivery: "delivery", delivered: "delivery", deliver: "delivery", shipping: "delivery",
};

// Words that say little about meaning, left out so they don't make unrelated texts look alike.
const STOP_WORDS = new Set(
  ("a an and are as at be by can do does for from get gets give gives how i if in is it its may me must my no not of on or our " +
    "the their them they this to up us we what when who will with without you your any after before than that there these " +
    "which while within into about all only also has have had need needs").split(" "),
);

/** FNV-1a: a small, fixed hash, so the same word lands on the same number everywhere. */
function hash(word) {
  let h = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    h ^= word.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** Lower case, split into words, drop stop words, fold same-meaning words together. */
function concepts(text) {
  return String(text)
    .toLowerCase()
    .replace(/%/g, " % ")
    .split(/[^a-z0-9%]+/)
    .filter((w) => w && !STOP_WORDS.has(w) && !/^\d+$/.test(w))
    .map((w) => SAME_MEANING[w] ?? w.replace(/(ing|ed|es|s)$/, ""));
}

/**
 * The test embedder: deterministic, offline, and the same in the Worker, the
 * tests and Node. Each word adds 1 at the place its hash picks, then the vector
 * is scaled to length 1. Texts that share words (after folding) point the same
 * way; texts with no word in common are at a right angle (similarity 0).
 * It tests the wiring (company filter, citations, threshold), never quality.
 */
export function testEmbed(text) {
  const vector = new Array(DIMENSIONS).fill(0);
  for (const word of concepts(text)) vector[hash(word) % DIMENSIONS] += 1;
  const length = Math.hypot(...vector);
  // A text with no words left would give a vector of zeros, which has no direction
  // (cosine distance is undefined). One fixed place keeps it valid and far from everything.
  if (length === 0) {
    vector[DIMENSIONS - 1] = 1;
    return vector;
  }
  return vector.map((n) => n / length);
}

// ---------------------------------------------------------------------------
// One passage per rule

export const LIMITS = { maxDocumentChars: 20_000, maxRules: 100, maxRuleChars: 1_000, maxTitleChars: 200 };

/**
 * Splits a policy document into one passage per numbered rule.
 *
 * The format (policies/<set>/<document>.md):
 *   # Title                 line 1, required
 *   Owner: ...              any lines before the first rule (owner, date, notes)
 *
 *   1. One rule, on one line.
 *   2. The next rule.
 *
 * Each passage keeps its real line number in the file, counting the title and
 * blank lines, so a citation such as "Discounts, line 5" can be checked by
 * opening the file. Text after the first rule that isn't a rule is refused,
 * rather than silently dropped from what the search can find.
 */
export function splitDocument(text) {
  if (typeof text !== "string" || text.trim() === "") throw new Error("The document is empty.");
  if (text.length > LIMITS.maxDocumentChars) {
    throw new Error(`The document has ${text.length} characters; the limit is ${LIMITS.maxDocumentChars}. Split it into smaller documents.`);
  }
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const heading = /^#\s+(.+?)\s*$/.exec(lines[0] ?? "");
  if (!heading) throw new Error('The first line must be the title, written as "# Title".');
  const title = heading[1];
  if (title.length > LIMITS.maxTitleChars) throw new Error(`The title is longer than ${LIMITS.maxTitleChars} characters.`);

  const passages = [];
  lines.forEach((raw, index) => {
    if (index === 0) return;
    const line = raw.trim();
    const rule = /^(\d+)[.)]\s+(.+)$/.exec(line);
    if (rule) {
      const content = rule[2].trim();
      if (content.length > LIMITS.maxRuleChars) {
        throw new Error(`The rule on line ${index + 1} has ${content.length} characters; the limit is ${LIMITS.maxRuleChars}.`);
      }
      passages.push({ line: index + 1, content });
    } else if (line !== "" && passages.length > 0) {
      throw new Error(`Line ${index + 1} is not a numbered rule. Write each rule on one line, starting with its number, such as "3. ...".`);
    }
  });

  if (passages.length === 0) throw new Error('The document has no numbered rules. Write each rule on its own line, such as "1. ...".');
  if (passages.length > LIMITS.maxRules) throw new Error(`The document has ${passages.length} rules; the limit is ${LIMITS.maxRules}.`);
  return { title, passages };
}

/** A document id the citation and the database accept: lower case letters, digits and hyphens. */
export const DOCUMENT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

// ---------------------------------------------------------------------------
// Thresholds and scoring for the retrieval question set (book lesson 19.16).
// The Worker, the CI test and npm run eval:retrieval all use these, so the
// number CI checks is computed exactly like the one the real model reports.

/**
 * The lowest similarity (1 − cosine distance) a policy search accepts; below
 * it, it abstains. Each model spreads its scores differently, so each has its
 * own. Tuned with npm run eval:retrieval (see NOTES.md):
 *   bge-m3: off-topic questions scored at most 0.401 and the weakest answering
 *     passage 0.644, so 0.52 sits in the middle of the gap (the book starts at 0.5).
 *   test embedder: off-topic questions share no word with any rule and score 0,
 *     so 0.3 (the book's starting point) is kept.
 */
export const THRESHOLDS = {
  [REAL_MODEL]: 0.52,
  [TEST_MODEL]: 0.3,
};

/** Keeps the rows at or above the threshold; none kept means abstain. Rows come nearest first. */
export function keepAbove(rows, threshold) {
  const passages = rows.filter((row) => row.similarity >= threshold);
  return { abstained: passages.length === 0, passages };
}

/**
 * Scores answers against the question set. answers maps a question id to
 * { abstained, passages: [{ document_id, line }] }, as search_sales_policy returns it.
 * found: answerable questions with an expected passage in the top three.
 * abstained: off-topic questions where the search abstained.
 */
export function scoreRetrieval(questions, answers) {
  const results = questions.map((q) => {
    const answer = answers[q.id];
    if (!answer) throw new Error(`No answer for question ${q.id}.`);
    const top = answer.passages.slice(0, 3);
    const ok =
      q.expected === "abstain"
        ? answer.abstained
        : top.some((p) => q.expected.some((e) => e.document_id === p.document_id && e.line === p.line));
    return { id: q.id, kind: q.expected === "abstain" ? "off-topic" : "answerable", ok };
  });
  const count = (kind) => results.filter((r) => r.kind === kind);
  return {
    found: count("answerable").filter((r) => r.ok).length,
    answerable: count("answerable").length,
    abstained: count("off-topic").filter((r) => r.ok).length,
    offTopic: count("off-topic").length,
    results,
  };
}

/**
 * find_products' hybrid search (book lesson 19.15): search by meaning finds what a
 * product is for, search by words finds a size code such as 950g, which embeddings
 * treat as nearly any other number. Meaning rows count only at or above the
 * threshold; a word match counts as it is, since the word is really there.
 * The two lists are merged by reciprocal rank fusion: a product scores
 * 1/(60 + rank) in each list it is in (the usual k = 60), so one found both
 * ways comes first. meaningRows and wordRows come best first.
 */
export function fuseProducts(meaningRows, wordRows, threshold, limit) {
  const merged = new Map();
  const add = (rows, way) =>
    rows.forEach((row, i) => {
      const entry = merged.get(row.product_id) ?? { row, score: 0, matched_by: [] };
      entry.score += 1 / (60 + i + 1);
      entry.matched_by.push(way);
      merged.set(row.product_id, entry);
    });
  add(meaningRows.filter((row) => row.similarity >= threshold), "meaning");
  add(wordRows, "words");
  const similarity = new Map(meaningRows.map((row) => [row.product_id, row.similarity]));
  const products = [...merged.values()]
    .sort((a, b) => b.score - a.score || a.row.product_id - b.row.product_id)
    .slice(0, limit)
    .map(({ row, matched_by }) => ({
      product_id: row.product_id,
      name: row.name,
      description: row.description,
      list_price: row.list_price,
      similarity: similarity.get(row.product_id) ?? null,
      matched_by,
    }));
  return { abstained: products.length === 0, products };
}

/** Product search has its own threshold: short descriptions score differently from policy rules. */
export const PRODUCT_THRESHOLDS = {
  [REAL_MODEL]: 0.55,
  [TEST_MODEL]: 0.3,
};
