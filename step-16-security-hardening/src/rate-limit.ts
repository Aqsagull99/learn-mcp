import type { RpcRequest } from "./audit";
import { errorCode, log } from "./log";
import type { TenantContext } from "./tenant";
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

const tooManyCalls = (seconds: number) =>
  `Rate limit reached: too many requests in a minute, so this one was not run. Wait ${seconds} seconds, then try again.`;

/** Seconds this person must wait, or 0. If the count can't be read, the request goes on: it is still signed in, and writes keep their own stricter limit. */
async function secondsToWait(ctx: TenantContext): Promise<number> {
  try {
    return await userStateFor(ctx).takeCallSlot(ownerOf(ctx));
  } catch (error) {
    log("call_limit_unavailable", { orgId: ctx.orgId, code: errorCode(error) }, "error");
    return 0;
  }
}

/**
 * The limit on every MCP request (step 16): 120 a minute per person and
 * company, in cloudflare.config.ts. It covers what writeLimit doesn't: reads,
 * searches (which cost Workers AI), events/poll, tasks/* and webhook renewals.
 * Returns null, or the answer to send.
 */
export async function callLimit(ctx: TenantContext, rpc: RpcRequest): Promise<Response | null> {
  const seconds = await secondsToWait(ctx);
  if (seconds === 0) return null;
  const message = tooManyCalls(seconds);
  // A tool error is something the model reads and can explain. Other methods get a plain 429.
  if (rpc.tool) return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { resultType: "complete", ...toolError(message) } });
  return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32025, message } }, { status: 429, headers: { "retry-after": String(seconds) } });
}

/** The same limit for a signed-in page, where no company is chosen yet. Company ids are 32 random characters, so none can be this one. */
export const pageLimit = async (userId: string) =>
  (await secondsToWait({ orgId: "no-company", userId, role: "member", tier: "shared", requestId: "page" })) === 0;
