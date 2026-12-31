import { log } from "./log";
import { acceptedContent, CLIENT_CAPABILITIES_META_KEY, createRequestStateCodec, inputRequired, type ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { canonicalJson } from "./events";
import type { TenantContext } from "./tenant";
import { CONFIRMATION_META } from "./order-shapes";
import { toolError } from "./tool-helpers";
import { ownerOf, userStateFor } from "./user-state";

/*
 * Asks a person before a tool does something that can't be undone (step 16,
 * risk 1 in SECURITY.md). The first call changes nothing. It answers with:
 *   - a form (elicitation), when the client can show one. The user types a word
 *     to confirm, and the client sends the call again with the answer.
 *   - otherwise a summary and a confirmation_token, which a second call must
 *     send back.
 *
 * The server keeps no memory between the two calls, so it hands the client a
 * sealed note (requestState, or the token) and checks it when it comes back.
 * Each tool works out its message again on the second call, and the message is
 * part of the seal: if what would happen has changed, the old yes is refused.
 */

export const CONFIRM_SECONDS = 5 * 60;
const ANSWER_KEY = "confirm";

/** What one confirmation is for. */
export interface ConfirmRequest {
  tool: string;
  /** The tool's own arguments, exactly as they arrived. */
  args: Record<string, unknown> & { confirmation_token?: string };
  /** Exactly what will happen, in words for the user. */
  message: string;
  /** What the user types to say yes. */
  word: string;
}

type Way = "form" | "two-call";

/** The extra argument of every tool that asks first. Only clients without elicitation use it. */
export const confirmationToken = z
  .string()
  .max(1000)
  .regex(/^[\w.-]+$/, "Send the confirmation_token exactly as it was given.")
  .optional()
  .describe(
    "Leave this out on the first call. If the reply gives a confirmation_token, show the user what will happen and send the " +
      "token back, with the same arguments, only after they have clearly said yes.",
  );

/**
 * What the seal is tied to. The codec signs a hash of this text into the state
 * and compares it on the way back, so a yes counts only for the same company,
 * user, connected app, tool, arguments and message, and in the same way (a
 * token from the two-call way never replaces a form). The codec checks only
 * what is listed here, plus its own expiry time.
 */
export function bindingOf(ctx: Pick<TenantContext, "orgId" | "userId">, clientId: string, way: Way, { tool, args, message }: Omit<ConfirmRequest, "word">): string {
  const { confirmation_token: _token, ...toolArgs } = args;
  return canonicalJson([ctx.orgId, ctx.userId, clientId, way, tool, toolArgs, message]);
}

/** True when this request's client says it can show a form. An older client says nothing, so it gets two calls. */
function showsForms(req: ServerContext): boolean {
  const envelope = req.mcpReq.envelope as Record<string, unknown> | undefined;
  const caps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: { form?: unknown; url?: unknown } } | undefined;
  if (!caps?.elicitation) return false;
  // An empty elicitation capability means forms; one that lists only url doesn't.
  return caps.elicitation.form !== undefined || caps.elicitation.url === undefined;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Returns null when a person has confirmed exactly this call. Otherwise returns what the tool must answer, having done nothing. */
export async function confirm(ctx: TenantContext, req: ServerContext, request: ConfirmRequest) {
  const { tool, args, message, word } = request;
  const way: Way = showsForms(req) ? "form" : "two-call";
  const codec = createRequestStateCodec<{ id: string }>({
    key: env.CONFIRMATION_SECRET,
    ttlSeconds: CONFIRM_SECONDS,
    bind: (context) => bindingOf(ctx, context.http?.authInfo?.clientId ?? "", way, request),
  });

  // One reply for every kind of refusal, so it teaches an attacker nothing. The log keeps the reason.
  const refuse = (reason: string) => {
    log("confirmation_refused", { tool, reason, orgId: ctx.orgId, requestId: ctx.requestId }, "warn");
    return toolError(
      "Nothing was changed: that confirmation isn't valid. It may have expired, been used already, or been given for something else. Call the tool again, without a confirmation, to start over.",
    );
  };

  // No verify hook is set on the server, because a hook isn't told the tool's name or
  // arguments. So this is the raw text the client sent, and nothing is trusted until verify().
  const answers = req.mcpReq.inputResponses;
  const echoed = req.mcpReq.requestState<unknown>();
  const token = args.confirmation_token;
  const state = way === "form" ? echoed : token;

  if (state === undefined) {
    // An answer with no state, or one sent the other way, is a broken or forged retry.
    if (answers !== undefined || echoed !== undefined || token !== undefined) return refuse("missing");
    const sealed = await codec.mint({ id: crypto.randomUUID() }, req);
    if (way === "form") {
      return inputRequired({
        inputRequests: {
          [ANSWER_KEY]: inputRequired.elicit({
            message,
            requestedSchema: {
              type: "object",
              properties: { typed: { type: "string", title: `Type ${word} to confirm`, maxLength: 300 } },
              required: ["typed"],
            },
          }),
        },
        requestState: sealed,
      });
    }
    const reply = toolError(
      `Not done yet: this needs the user's confirmation.\n${message}\n` +
        `Show the user exactly this and ask them to type ${word}. Only if they do, call ${tool} again within ${CONFIRM_SECONDS / 60} minutes ` +
        `with the same arguments and this confirmation_token. Never confirm for them.\nconfirmation_token: ${sealed}`,
    );
    // The same for our own order form, which shows the message and a button (widgets/order-form).
    return { ...reply, _meta: { [CONFIRMATION_META]: { message, token: sealed } } };
  }

  let id: string;
  try {
    if (typeof state !== "string") throw new Error("malformed");
    ({ id } = await codec.verify(state, req));
  } catch (error) {
    // The codec's own reasons are single words ("expired", "mismatch"). Anything else could quote what the client sent.
    const reason = (error as Error).message;
    return refuse(/^[a-z_-]{1,30}$/i.test(reason) ? reason : "invalid");
  }

  if (way === "form") {
    const answer = acceptedContent(answers, ANSWER_KEY, z.object({ typed: z.string().max(300) }));
    if (!answer) return toolError("Nothing was changed: the user didn't confirm.");
    if (!same(answer.typed, word)) return toolError(`Nothing was changed: the user had to type ${word} to confirm, and typed something else.`);
  }

  // Each yes works once. Without this, one yes to an import could be sent again and import twice.
  const fresh = await userStateFor(ctx).useConfirmation(ownerOf(ctx), id, CONFIRM_SECONDS * 1000);
  return fresh ? null : refuse("used");
}
