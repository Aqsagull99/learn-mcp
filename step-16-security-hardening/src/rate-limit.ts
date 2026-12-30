import type { TenantContext } from "./tenant";
import { toolError } from "./tool-helpers";
import { ownerOf, userStateFor } from "./user-state";

/**
 * The write-tool rate limit (step 11): each person may make at most
 * WRITE_CALLS_PER_MINUTE write calls (20 in cloudflare.config.ts) in any 60
 * seconds, counted in their own UserState Durable Object, so it holds across
 * every chat, client and Worker instance. Read-only tools are never limited.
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
    console.error(JSON.stringify({ event: "write_limit_unavailable", orgId: ctx.orgId, error: String(error) }));
    return toolError("The server couldn't check the write limit just now, so nothing was changed. Try again in a few seconds.");
  }
  if (slot.ok) return null;

  console.warn(JSON.stringify({ event: "write_rate_limited", orgId: ctx.orgId, retryAfterSeconds: slot.retryAfterSeconds }));
  return toolError(
    `Rate limit reached: each person can make at most ${slot.limit} changes a minute, and this one was not made. ` +
      `Try again in ${slot.retryAfterSeconds} seconds (after ${slot.retryAt}). Nothing was lost: call the same tool ` +
      `again then. Reading tools (lists, summaries, view_draft) still work in the meantime.`,
  );
}
