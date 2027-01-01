import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createdOrderSchema } from "./order-shapes";
import { CREATES, createOrderInput, MAX_LINES, nameText, orderLineInput, orderQuestion, recordedOrderText, recordOrder } from "./order-tools";
import { writeLimit } from "./rate-limit";
import type { TenantContext } from "./tenant";
import { READ_ONLY, safely, toolError } from "./tool-helpers";
import { type Draft, ownerOf, userStateFor } from "./user-state";
import { NEEDS } from "./scopes";
import { confirm, confirmationToken } from "./confirm";

/*
 * The draft order: an order the user builds over several messages ("add 10
 * Green Tea", later "and 5 Crisps", later "it's for Shop A"), kept in their
 * own UserState Durable Object between calls. The handler stays stateless:
 * each call finds the person's object by the name the tenant module builds
 * from the verified token, never from tool input.
 *
 * The draft belongs to the person, not to one chat: the same draft shows up in
 * every chat and in every AI app they connect (Claude, ChatGPT).
 */

/** Adds to what exists; calling it twice adds the quantities twice. */
const ADDS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
/** Deletes the draft; doing it twice leaves the same empty draft. */
const DELETES = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;

const draftOutput = z.object({
  customer: z.string().nullable().describe("The customer the order is for, or null if not chosen yet."),
  items: z.array(z.object({ product: z.string(), quantity: z.number() })),
  updatedAt: z.string().nullable().describe("When the draft last changed, or null when there is no draft."),
});

const addToDraftInput = z
  .object({
    customer: nameText
      .optional()
      .describe("The customer's exact name or email, when the user says it. Replaces the draft's customer. Leave out to keep it."),
    items: z
      .array(orderLineInput)
      .max(MAX_LINES, `At most ${MAX_LINES} products at once.`)
      .default([])
      .describe("Products to add and how many of each. A product already in the draft gets this quantity added to it."),
  })
  .strict()
  .refine((input) => input.customer !== undefined || input.items.length > 0, "Give a customer, at least one product, or both.");

/** A short text for the model: what is in the draft and what is missing. */
function draftText(draft: Draft, lead: string): string {
  if (draft.items.length === 0 && !draft.customer) return `${lead} The draft order is empty.`;
  const lines = draft.items.map((line) => `- ${line.product} x${line.quantity}`).join("\n") || "- (no products yet)";
  const next = !draft.customer
    ? "It has no customer yet: ask the user which one."
    : draft.items.length === 0
      ? "It has no products yet."
      : "When the user confirms, record it with submit_draft.";
  return `${lead} Draft order for ${draft.customer ?? "(no customer yet)"}:\n${lines}\nPrices are today's list prices, read when it is submitted. ${next}`;
}

export function registerDraftTools(server: McpServer, ctx: TenantContext): void {
  const owner = ownerOf(ctx);
  // The person's own object: "org:<orgId>:user:<userId>", from the verified token.
  const state = () => userStateFor(ctx);

  server.registerTool(
    "add_to_draft",
    {
      scopeChallenge: NEEDS.write,
      title: "Add to the draft order",
      description:
        "Add products to the signed-in user's draft order, and set or change its customer. Use it when the user builds " +
        "an order over several messages ('start an order with 10 Green Tea', then 'add 5 Crisps', then 'it's for Shop A'). " +
        "The draft is kept between messages and chats until it is submitted or cleared. A product already in the draft " +
        "gets the new quantity added to it. Names are checked when the draft is submitted, not now. Nothing is recorded " +
        "until submit_draft. When the user gives the whole order in one message, use create_order instead.",
      inputSchema: addToDraftInput,
      outputSchema: draftOutput,
      annotations: ADDS,
    },
    async ({ customer, items }) => {
      const limited = await writeLimit(ctx);
      if (limited) return limited;
      const result = await state().addToDraft(owner, { customer, items });
      if (!result.ok) return toolError(result.message);
      return { content: [{ type: "text", text: draftText(result.draft, "Added.") }], structuredContent: result.draft };
    },
  );

  server.registerTool(
    "view_draft",
    {
      scopeChallenge: NEEDS.read,
      title: "Show the draft order",
      description:
        "Show the signed-in user's draft order: its customer and the products with quantities, as built with " +
        "add_to_draft. Use it when the user asks what is in their order so far, or before submit_draft to confirm it. " +
        "Changes nothing.",
      inputSchema: z.object({}).strict(),
      outputSchema: draftOutput,
      annotations: READ_ONLY,
    },
    async () => {
      const draft = await state().viewDraft(owner);
      return { content: [{ type: "text", text: draftText(draft, "").trim() }], structuredContent: draft };
    },
  );

  server.registerTool(
    "clear_draft",
    {
      scopeChallenge: NEEDS.write,
      title: "Delete the draft order",
      description:
        "Delete the signed-in user's draft order: its customer and every product. Use it only when the user asks to " +
        "start over, cancel or throw away the draft. It can't be undone, so it asks the user to confirm. It records " +
        "nothing, and recorded orders are not affected.",
      inputSchema: z.object({ confirmation_token: confirmationToken }).strict(),
      outputSchema: z.object({ cleared: z.boolean().describe("True if there was a draft to delete.") }),
      annotations: DELETES,
    },
    async (args, req) => {
      const limited = await writeLimit(ctx);
      if (limited) return limited;
      const draft = await state().viewDraft(owner);
      if (draft.customer || draft.items.length > 0) {
        const products = draft.items.map((line) => `${line.product} x${line.quantity}`).join(", ") || "no products yet";
        const message = `This deletes your draft order for ${draft.customer ?? "(no customer yet)"}: ${products}. It can't be undone.`;
        const stop = await confirm(ctx, req, { tool: "clear_draft", args, message, word: "delete" });
        if (stop) return stop;
      }
      const result = await state().clearDraft(owner);
      if (!result.ok) return toolError(result.message);
      const text = result.cleared ? "The draft order was deleted." : "There was no draft order to delete.";
      return { content: [{ type: "text", text }], structuredContent: { cleared: result.cleared } };
    },
  );

  server.registerTool(
    "submit_draft",
    {
      scopeChallenge: NEEDS.write,
      title: "Record the draft order",
      description:
        "Record the signed-in user's draft order as a real order: the draft's customer and products, at today's list " +
        "prices, dated today. Show the draft with view_draft first; this tool then asks the user to confirm. It checks that the " +
        "draft has a customer and products and that every name exists in the company; if anything is wrong nothing is " +
        "recorded and the draft stays, so the user can fix it with add_to_draft. The draft is deleted only after the " +
        "order is saved. Calling it again after a success records nothing more: the draft is empty then.",
      inputSchema: z.object({ confirmation_token: confirmationToken }).strict(),
      outputSchema: createdOrderSchema,
      annotations: CREATES,
    },
    async (args, req) => {
      const limited = await writeLimit(ctx);
      if (limited) return limited;
      const stub = state();
      // Ask about the draft as it is now. One that can't be recorded isn't asked about: the checks below say why.
      const draft = await stub.viewDraft(owner);
      const asked = createOrderInput.safeParse({ customer: draft.customer, items: draft.items });
      if (asked.success) {
        const question = await safely(() => orderQuestion(ctx, asked.data));
        if (!question.ok) return question.error;
        const stop = await confirm(ctx, req, { tool: "submit_draft", args, message: question.value, word: "record" });
        if (stop) return stop;
      }
      // Holds the draft, so a second submit or a change in the meantime is refused.
      const start = await stub.beginSubmit(owner);
      if (!start.ok) return toolError(start.message);

      // The same checks create_order makes, before anything touches the database.
      const checked = createOrderInput.safeParse({ customer: start.customer, items: start.items });
      if (!checked.success) {
        await stub.finishSubmit(owner, start.version, false);
        return toolError(`The draft can't be recorded: ${checked.error.issues.map((issue) => issue.message).join(" ")} Fix it with add_to_draft or clear_draft.`);
      }

      // The draft may have changed between the question and the hold: then the yes was for another order.
      if (!asked.success || JSON.stringify(asked.data) !== JSON.stringify(checked.data)) {
        await stub.finishSubmit(owner, start.version, false);
        return toolError("The draft changed while it was being confirmed, so nothing was recorded. Call submit_draft again.");
      }

      // Saved in Neon through the tenant module, exactly as create_order saves an order.
      const saved = await safely(() => recordOrder(ctx, checked.data));
      // Only now, after the order is saved, is the draft deleted. On failure it stays.
      await stub.finishSubmit(owner, start.version, saved.ok);
      if (!saved.ok) return saved.error;

      return {
        content: [{ type: "text", text: `${recordedOrderText(saved.value)}\nThe draft order is now empty.` }],
        structuredContent: saved.value,
      };
    },
  );
}
