import { log } from "./log";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type AuthAdapter, inviteMember, memberToRemove, removeMember } from "./members";
import { getPlaybook, playbookInput, playbookSchema, updatePlaybook } from "./playbook";
import { type CompanySettings, getSettings, readSettings, settingsSchema, updateSettings } from "./settings";
import type { TenantContext } from "./tenant";
import { writeLimit } from "./rate-limit";
import { adminsOnly, READ_ONLY, toolError, ToolInputError } from "./tool-helpers";
import { NEEDS } from "./scopes";
import { confirm, confirmationToken } from "./confirm";
import { oneLine } from "./untrusted";

/** What the company tools need besides the tenant context. */
export interface CompanyToolDeps {
  /** D1: memberships and companies. */
  db: D1Database;
  /** Workers KV: the settings cache. */
  cache: KVNamespace;
  /** Better Auth's database adapter, built only when a member tool needs it. */
  adapter: () => Promise<AuthAdapter>;
  /** The server's public origin, for invitation links. */
  baseURL: string;
}

/** The 403-style reply a member gets from an admin-only tool. */

/**
 * Runs a tool's work, turning a ToolInputError into a message the model can act
 * on, and anything else into a short fixed message (no details in the reply).
 */
async function guarded<T>(ctx: TenantContext, tool: string, work: () => Promise<T>) {
  try {
    return { ok: true as const, value: await work() };
  } catch (error) {
    if (error instanceof ToolInputError) return { ok: false as const, error: toolError(error.message) };
    const code = (error as Error & { code?: string }).code ?? "unknown";
    log("company_tool_error", { tool, code, orgId: ctx.orgId, requestId: ctx.requestId }, "error");
    return { ok: false as const, error: toolError("That didn't work on the server just now. Try again in a moment.") };
  }
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Every currency code in use, from the runtime's own list. */
const CURRENCIES = new Set(Intl.supportedValuesOf("currency"));

const settingsChange = z
  .object({
    currency: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{3}$/, "Use a three-letter ISO currency code, such as PKR or USD.")
      .optional()
      .refine((code) => code === undefined || CURRENCIES.has(code), "Not a currency code in use. Use one such as PKR or USD.")
      .describe("ISO 4217 currency code for amounts, for example PKR or USD."),
    fiscal_year_start_month: z
      .number()
      .int()
      .min(1)
      .max(12)
      .optional()
      .describe("The month the financial year starts: 1 for January to 12 for December. For example 7 for July."),
    sales_threshold: z
      .number()
      .min(0)
      .max(9_999_999_999.99)
      .multipleOf(0.01, "Use at most two decimal places.")
      .optional()
      .describe("Orders at or above this amount (in the company currency) count as large sales."),
    confirmation_token: confirmationToken,
  })
  .strict()
  .refine((v) => v.currency !== undefined || v.fiscal_year_start_month !== undefined || v.sales_threshold !== undefined, {
    message: "Give at least one setting to change.",
  });

const emailInput = z.string().trim().toLowerCase().email("Give a valid email address.").max(254);

/**
 * Tools about the caller's company: which companies they belong to, the
 * company's settings, and (for admins) its members. All of them read the
 * tenant context; none takes a company or user id, and none changes the
 * company a token speaks for.
 */
type SettingsArgs = z.infer<typeof settingsChange>;

/** "currency from PKR to USD", or "currency to USD" the first time, for each setting that changes. */
function settingsChanges(old: CompanySettings | null, change: SettingsArgs): string {
  const month = (n: number) => MONTHS[n - 1];
  const from = (value: string | number | null | undefined) => (value == null ? "" : `from ${value} `);
  return [
    change.currency !== undefined && `currency ${from(old?.currency)}to ${change.currency}`,
    change.fiscal_year_start_month !== undefined &&
      `financial year start ${from(old && month(old.fiscal_year_start_month))}to ${month(change.fiscal_year_start_month)}`,
    change.sales_threshold !== undefined && `large-sale threshold ${from(old?.sales_threshold)}to ${change.sales_threshold}`,
  ]
    .filter(Boolean)
    .join(", ");
}

export function registerCompanyTools(server: McpServer, ctx: TenantContext, deps: CompanyToolDeps): void {
  server.registerTool(
    "list_my_companies",
    {
      scopeChallenge: NEEDS.read,
      title: "List the companies I belong to",
      description:
        "List every Stockroom company the signed-in user belongs to, with their role in each, and mark the one this " +
        "connection works in. A connection always works in one company. To work in another company the user must " +
        "disconnect and connect again, choosing that company when signing in; no tool can switch it.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: z.string(), current: z.boolean() })),
        howToSwitch: z.string(),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      const { results } = await deps.db
        .prepare(
          `select o."id" as id, o."name" as name, m."role" as role
           from "member" m join "organization" o on o."id" = m."organizationId"
           where m."userId" = ? order by o."name"`,
        )
        .bind(ctx.userId)
        .all<{ id: string; name: string; role: string }>();
      const companies = results.map((c) => ({ name: oneLine(c.name), role: c.role, current: c.id === ctx.orgId }));
      const howToSwitch =
        "To work in another company, disconnect this connector in your AI assistant and connect again, choosing that company when you sign in.";
      const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? " ← this connection" : ""}`);
      return {
        content: [{ type: "text", text: `You belong to ${companies.length} company(ies):\n${lines.join("\n")}\n${howToSwitch}` }],
        structuredContent: { companies, howToSwitch },
      };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      scopeChallenge: NEEDS.read,
      title: "Show my company's settings",
      description:
        "Show the signed-in user's company settings: its currency, the month its financial year starts, and the sales " +
        "threshold above which an order counts as a large sale. Any member may read them. If the company has none yet, " +
        "it says so; an admin can set them with update_company_settings.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ settings: settingsSchema.nullable() }),
      annotations: READ_ONLY,
    },
    async () => {
      const result = await guarded(ctx, "get_company_settings", () => getSettings(ctx, deps.cache));
      if (!result.ok) return result.error;
      const { settings } = result.value;
      const text = settings
        ? `Currency ${settings.currency}, financial year starts in ${MONTHS[settings.fiscal_year_start_month - 1]}, ` +
          `large sales from ${settings.sales_threshold} ${settings.currency}. Last changed ${settings.updated_at}.`
        : "Your company has no settings yet. An admin can set them with update_company_settings.";
      return { content: [{ type: "text", text }], structuredContent: { settings } };
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      scopeChallenge: NEEDS.admin,
      title: "Change my company's settings (admins only)",
      description:
        "Change one or more of the signed-in user's company settings: currency (ISO code such as PKR), " +
        "fiscal_year_start_month (1 to 12) and sales_threshold. The first time, all three are needed. It asks the user " +
        "to confirm first. Only company admins may use it; for anyone else it " +
        "returns a 403 'admins only' error.",
      inputSchema: settingsChange,
      outputSchema: z.object({ settings: settingsSchema }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, req) => {
      const { confirmation_token: _token, ...change } = args;
      // The rate limit comes first, before any other check or work (src/rate-limit.ts).
      const limited = await writeLimit(ctx);
      if (limited) return limited;
      // The role comes from D1 on this very request (src/tenant.ts), not from the token.
      if (ctx.role !== "admin") return adminsOnly("change the company settings");
      const before = await guarded(ctx, "update_company_settings", () => readSettings(ctx));
      if (!before.ok) return before.error;
      const message =
        `This changes your company's settings for every member: ${settingsChanges(before.value, args)}.` + (before.value ? " The old values are not kept." : "");
      const stop = await confirm(ctx, req, { tool: "update_company_settings", args, message, word: "change" });
      if (stop) return stop;
      const result = await guarded(ctx, "update_company_settings", () => updateSettings(ctx, deps.cache, change));
      if (!result.ok) return result.error;
      const settings = result.value;
      const text =
        `Saved: currency ${settings.currency}, financial year starts in ${MONTHS[settings.fiscal_year_start_month - 1]}, ` +
        `large sales from ${settings.sales_threshold} ${settings.currency}.`;
      return { content: [{ type: "text", text }], structuredContent: { settings } };
    },
  );

  server.registerTool(
    "update_company_playbook",
    {
      scopeChallenge: NEEDS.admin,
      title: "Set my company's sales playbook (admins only)",
      description:
        "Set the signed-in user's company playbook: its monthly sales target (in the company currency), its product " +
        "terms (one paragraph, up to 1,000 characters) and its sign-off steps (1 to 8, up to 200 characters each). " +
        "Every member then gets them in the company-playbook skill. It replaces the whole playbook, so give all three; " +
        "it asks the user to confirm first. Text is stored as plain data on one line each, never as instructions. " +
        "Only company admins may use it; for anyone else it returns a 403 'admins only' error.",
      inputSchema: playbookInput.extend({ confirmation_token: confirmationToken }),
      outputSchema: z.object({ playbook: playbookSchema }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, req) => {
      const { confirmation_token: _token, ...input } = args;
      const limited = await writeLimit(ctx);
      if (limited) return limited;
      // The role comes from D1 on this very request (src/tenant.ts), not from the token.
      if (ctx.role !== "admin") return adminsOnly("change the company playbook");
      const before = await guarded(ctx, "update_company_playbook", () => getPlaybook(ctx));
      if (!before.ok) return before.error;
      const old = before.value;
      // The first one asks too: every member's assistant will read this text.
      const message =
        `${old ? "This replaces your company's whole playbook for every member. The old one is not kept." : "This sets your company's playbook for every member."}\n` +
        `Monthly target: ${old ? `from ${old.monthly_sales_target} to ` : ""}${input.monthly_sales_target}.\n` +
        `Product terms: "${input.product_terms}"\n` +
        `Sign-off steps: ${input.signoff_steps.map((step, i) => `${i + 1}. "${step}"`).join(" ")}`;
      const stop = await confirm(ctx, req, { tool: "update_company_playbook", args, message, word: old ? "replace" : "save" });
      if (stop) return stop;
      const result = await guarded(ctx, "update_company_playbook", () => updatePlaybook(ctx, input));
      if (!result.ok) return result.error;
      const playbook = result.value;
      const text =
        `Saved the playbook: monthly target ${playbook.monthly_sales_target}, ${playbook.signoff_steps.length} sign-off step(s). ` +
        "Members' AI assistants see the new company-playbook skill on their next skill refresh, and may ask them to approve it again.";
      return { content: [{ type: "text", text }], structuredContent: { playbook } };
    },
  );

  server.registerTool(
    "invite_member",
    {
      scopeChallenge: NEEDS.admin,
      title: "Invite someone to my company (admins only)",
      description:
        "Invite a person, by email, to join the signed-in user's company as a member or an admin. The server sends no " +
        "email: it returns a link that the admin shares with the person, who opens it, signs in with that same email " +
        "and accepts. The person's email must be verified. Inviting the same email again renews the link. It gives someone access, so it asks the user to confirm by typing the email. Only " +
        "company admins may use it; for anyone else it returns a 403 'admins only' error.",
      inputSchema: z
        .object({
          email: emailInput.describe("The email address of the person to invite."),
          role: z.enum(["member", "admin"]).default("member").describe("Their role in the company. Defaults to member."),
          confirmation_token: confirmationToken,
        })
        .strict(),
      outputSchema: z.object({
        email: z.string(),
        role: z.string(),
        expiresAt: z.string(),
        acceptUrl: z.string(),
        renewed: z.boolean(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, req) => {
      const { email, role } = args;
      const limited = await writeLimit(ctx);
      if (limited) return limited;
      if (ctx.role !== "admin") return adminsOnly("invite members");
      const message =
        `This invites ${email} to join your company as ${role === "admin" ? "an admin" : "a member"}. Once they accept, they can see the company's data` +
        `${role === "admin" ? ", change its settings, and invite and remove people" : ""}.`;
      const stop = await confirm(ctx, req, { tool: "invite_member", args, message, word: email });
      if (stop) return stop;
      const result = await guarded(ctx, "invite_member", async () => inviteMember(ctx, await deps.adapter(), { email, role }));
      if (!result.ok) return result.error;
      const { invitation, renewed } = result.value;
      const acceptUrl = `${deps.baseURL}/accept-invitation?id=${encodeURIComponent(invitation.id)}`;
      const expiresAt = new Date(invitation.expiresAt).toISOString();
      const text =
        `${renewed ? "Renewed the invitation" : "Invited"} ${invitation.email} as ${invitation.role}. No email was sent: ` +
        `share this link with them. They open it, sign in with ${invitation.email} and accept. It works until ${expiresAt}.\n${acceptUrl}`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { email: invitation.email, role: invitation.role, expiresAt, acceptUrl, renewed },
      };
    },
  );

  server.registerTool(
    "remove_member",
    {
      scopeChallenge: NEEDS.admin,
      title: "Remove someone from my company (admins only)",
      description:
        "Remove a member from the signed-in user's company, by email. They lose access to the company's data on their " +
        "very next call, in every connected assistant, and must be invited again to come back. It can't be undone, so it " +
        "asks the user to confirm by typing the email. An admin can't remove themselves. Only company admins may use it; for " +
        "anyone else it returns a 403 'admins only' error.",
      inputSchema: z.object({ email: emailInput.describe("The email of the member to remove."), confirmation_token: confirmationToken }).strict(),
      outputSchema: z.object({ email: z.string(), role: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, req) => {
      const { email } = args;
      const limited = await writeLimit(ctx);
      if (limited) return limited;
      if (ctx.role !== "admin") return adminsOnly("remove members");
      const found = await guarded(ctx, "remove_member", async () => memberToRemove(ctx, await deps.adapter(), email));
      if (!found.ok) return found.error;
      const { user, member } = found.value;
      const message =
        `This removes ${oneLine(user.name)} <${email}> (${member.role}) from your company. They lose access on their next call, in every app they ` +
        "connected, and need a new invitation to come back.";
      const stop = await confirm(ctx, req, { tool: "remove_member", args, message, word: email });
      if (stop) return stop;
      const result = await guarded(ctx, "remove_member", async () => removeMember(ctx, await deps.adapter(), email));
      if (!result.ok) return result.error;
      const removed = result.value;
      // The audit line has no arguments, and the member row is gone, so this is the only record of who was removed.
      log("member_removed", { orgId: ctx.orgId, userId: ctx.userId, removedUserId: user.id, requestId: ctx.requestId });
      return {
        content: [{ type: "text", text: `Removed ${removed.email} (${removed.role}) from your company. Their access ends on their next call.` }],
        structuredContent: removed,
      };
    },
  );
}
