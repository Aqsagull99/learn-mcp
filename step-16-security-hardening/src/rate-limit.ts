import { env } from "cloudflare:workers";
import type { RpcRequest } from "./audit";
import { errorCode, log } from "./log";
import { type TenantContext, tenantObjectName } from "./tenant";
import { toolError } from "./tool-helpers";
import { ownerOf, userStateFor } from "./user-state";

/**
 * The write-tool rate limit (step 11): each person may make at most
 * WRITE_CALLS_PER_MINUTE write calls (20 in cloudflare.config.ts) in any 60
 * seconds, counted in their own UserState Durable Object, so it holds across
 * every chat, client and Worker instance. Reads have their own, looser limit
 * (callLimit below).
 *
 * Every write tool calls this first, before any other check or work:
 *
 *   const limited = await writeLimit(ctx);
 *   if (limited) return limited;
 *
 * test/rate-limit.test.ts finds every tool the server lists as not read-only
 * and checks that each one is refused once the limit is reached, so a new
 * write tool that forgets this line fails the tests.
 */
export async function writeLimit(ctx: TenantContext) {
  let slot;
  try {
    slot = await userStateFor(ctx).takeWriteSlot(ownerOf(ctx));
  } catch (error) {
    // If the limit can't be checked, the write doesn't happen: closed, not open.
    log("write_limit_unavailable", { orgId: ctx.orgId, code: errorCode(error) }, "error");
    return toolError("The server couldn't check the write limit just now, so nothing was changed. Try again in a few seconds.");
  }
  if (slot.ok) return null;

  log("write_rate_limited", { orgId: ctx.orgId, retryAfterSeconds: slot.retryAfterSeconds }, "warn");
  return toolError(
    `Rate limit reached: each person can make at most ${slot.limit} changes a minute, and this one was not made. ` +
      `Try again in ${slot.retryAfterSeconds} seconds (after ${slot.retryAt}). Nothing was lost: call the same tool ` +
      `again then. Reading tools (lists, summaries, view_draft) still work in the meantime.`,
  );
}

/** The same words for every limit, so a client can tell people when to come back. */
const TOO_MANY_CALLS = "Rate limit reached: too many requests in a minute, so this one was not run. Wait 60 seconds, then try again.";

/** True while this key may make one more request. If Cloudflare's limiter fails, the request goes on: it is still signed in, and writes keep their own stricter limit. */
async function underLimit(key: string): Promise<boolean> {
  try {
    return (await env.CALL_LIMITER.limit({ key })).success;
  } catch (error) {
    log("call_limit_unavailable", { code: errorCode(error) }, "error");
    return true;
  }
}

/**
 * The limit on every MCP request (step 16): 120 a minute per person and
 * company, in cloudflare.config.ts. It covers what writeLimit doesn't: reads,
 * searches (which cost Workers AI), events/poll, tasks/* and webhook renewals.
 * Cloudflare counts per location, so it is approximate: good enough to stop a
 * loop, not to bill by. Returns null, or the answer to send.
 */
export async function callLimit(ctx: TenantContext, rpc: RpcRequest): Promise<Response | null> {
  if (await underLimit(tenantObjectName(ctx))) return null;
  // A tool error is something the model reads and can explain. Other methods get a plain 429.
  if (rpc.tool) return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { resultType: "complete", ...toolError(TOO_MANY_CALLS) } });
  return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32025, message: TOO_MANY_CALLS } }, { status: 429, headers: { "retry-after": "60" } });
}

/** The same limit for a signed-in page, where no company is chosen yet. */
export const pageLimit = (userId: string) => underLimit(`page:user:${userId}`);
