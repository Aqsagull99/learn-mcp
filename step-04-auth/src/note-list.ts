import { env } from "cloudflare:workers";
import type { Identity } from "./identity";
import { noteKeys } from "./tenant";
import type { NoteSummary } from "./tools";

/**
 * Reads the summary of every note this user owns, across every KV page.
 *
 * One KV list call returns at most 1,000 keys, plus a cursor when there are
 * more. Reading only the first page would silently hide the rest and make
 * totals wrong, so this follows the cursor until KV says the list is complete.
 *
 * It takes the verified identity rather than a prefix, so the prefix is always
 * the one src/tenant.ts builds and a caller can't list anyone else's notes.
 */
export async function listNoteSummaries(identity: Identity): Promise<NoteSummary[]> {
  const { prefix } = noteKeys(identity);
  const summaries: NoteSummary[] = [];
  let cursor: string | undefined;

  do {
    const page = await env.NOTES.list<NoteSummary>({ prefix, cursor });
    for (const key of page.keys) {
      if (key.metadata) summaries.push(key.metadata);
    }
    // A cursor exists only while the list is incomplete.
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  return summaries;
}
