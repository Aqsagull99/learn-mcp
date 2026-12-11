import { env } from "cloudflare:workers";
import { checkVectors, PRODUCT_THRESHOLDS, REAL_MODEL, TEST_MODEL, testEmbed, THRESHOLDS } from "../scripts/retrieval-lib.mjs";

// Embeddings for the Worker: bge-m3 through the AI binding, or the test
// embedder when EMBEDDINGS=test (tests and CI, set in vitest.config.ts), so
// tests need no network and no Cloudflare login.
//
// The question and the passages must be embedded by the same model: each model
// has its own map of meaning, and a distance between points on two different
// maps means nothing. So every stored row carries the model's name, and a
// search compares a question only with rows of the model that embedded it.

export { REAL_MODEL, TEST_MODEL };

// The thresholds live in scripts/retrieval-lib.mjs, beside the scoring that
// tunes them (npm run eval:retrieval), so the scripts and the Worker share one value.
export { PRODUCT_THRESHOLDS, THRESHOLDS };

// Workers AI takes a list of texts per call; smaller batches keep each request modest.
const BATCH = 50;

/** EMBEDDINGS isn't in cloudflare.config.ts (production never sets it), so it isn't in Env. */
const useTestEmbedder = () => (env as unknown as { EMBEDDINGS?: string }).EMBEDDINGS === "test";

/** The model this Worker embeds with right now. */
export const embeddingModel = (): string => (useTestEmbedder() ? TEST_MODEL : REAL_MODEL);

/** The threshold of the model this Worker embeds with. */
export const threshold = (): number => THRESHOLDS[embeddingModel()];

/** The product search's threshold for that model: short descriptions score differently from policy rules. */
export const productThreshold = (): number => PRODUCT_THRESHOLDS[embeddingModel()];

/**
 * Embeds texts and returns one vector of exactly 1,024 numbers per text, with
 * the model's name. Throws, loudly, if the model returns anything else.
 */
export async function embed(texts: string[]): Promise<{ model: string; vectors: number[][] }> {
  if (texts.length === 0) return { model: embeddingModel(), vectors: [] };
  if (useTestEmbedder()) return { model: TEST_MODEL, vectors: checkVectors(texts.map(testEmbed), texts.length) };

  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    const output = await env.AI.run(REAL_MODEL, { text: batch });
    // The output type is a union (queries, contexts, async jobs); for { text } it is { shape, data }.
    const data = (output as { data?: unknown }).data;
    vectors.push(...checkVectors(data, batch.length));
  }
  return { model: REAL_MODEL, vectors };
}
