// Embeddings from your machine (npm run embed, npm run eval:retrieval), through
// the Workers AI REST API, with the same checks as the Worker's AI binding.
//
// The token and account id come from .secrets.workers-ai (git-ignored):
//   CLOUDFLARE_ACCOUNT_ID=...
//   WORKERS_AI_API_TOKEN=...      a token with Workers AI Read and Edit, on this account only
//
// The name is WORKERS_AI_API_TOKEN on purpose, not CLOUDFLARE_API_TOKEN: Wrangler
// reads a CLOUDFLARE_API_TOKEN it finds and would use it for deploys too, with
// a token that can only run models.
//
// EMBEDDINGS=test (for example `EMBEDDINGS=test npm run embed -- ...`) uses
// the test embedder instead: no network, no token.

import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { checkVectors, REAL_MODEL, TEST_MODEL, testEmbed } from "./retrieval-lib.mjs";

const SECRETS_FILE = ".secrets.workers-ai";
const BATCH = 50;

function settings() {
  if (!existsSync(SECRETS_FILE)) {
    throw new Error(`${SECRETS_FILE} not found. It needs CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN (see scripts/workers-ai-rest.mjs).`);
  }
  const values = parseEnv(readFileSync(SECRETS_FILE, "utf8"));
  const accountId = values.CLOUDFLARE_ACCOUNT_ID;
  const token = values.WORKERS_AI_API_TOKEN;
  if (!accountId || !/^[0-9a-f]{32}$/.test(accountId)) throw new Error(`CLOUDFLARE_ACCOUNT_ID in ${SECRETS_FILE} is missing or not an account id.`);
  if (!token || token.includes("paste-your-token")) throw new Error(`WORKERS_AI_API_TOKEN in ${SECRETS_FILE} is missing or still the example value.`);
  return { accountId, token };
}

/** The model the scripts embed with right now. */
export const scriptModel = () => (process.env.EMBEDDINGS === "test" ? TEST_MODEL : REAL_MODEL);

/** One vector of exactly 1,024 numbers per text, and the model's name. */
export async function embedTexts(texts) {
  if (process.env.EMBEDDINGS === "test") return { model: TEST_MODEL, vectors: checkVectors(texts.map(testEmbed), texts.length) };

  const { accountId, token } = settings();
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${REAL_MODEL}`;
  const vectors = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ text: batch }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.success) {
      // Cloudflare's error messages name the problem; they never contain the token.
      const reason = (body.errors ?? []).map((e) => e.message).join("; ") || `HTTP ${response.status}`;
      throw new Error(`Workers AI refused the request: ${reason}`);
    }
    vectors.push(...checkVectors(body.result?.data, batch.length));
  }
  return { model: REAL_MODEL, vectors };
}
