import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant";

const memberSchema = z.object({
  name: z.string(),
  email: z.string(),
  role: z.string(),
  joinedAt: z.string(),
});

/** Tools about the signed-in person and their company. They read the tenant context, never a tool argument. */
export function registerAccountTools(server: McpServer, ctx: TenantContext, db: D1Database): void {
  server.registerTool(
    "who_am_i",
    {
      title: "Show who I am signed in as",
      description:
        "Show the Stockroom user ID, company ID, role (admin or member) and plan tier (shared or enterprise) this connection is signed in as. " +
        "Use it when the user asks which account or company they are using.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        userId: z.string(),
        orgId: z.string(),
        role: z.enum(["admin", "member"]),
        tier: z.enum(["shared", "enterprise"]),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => ({
      content: [{ type: "text", text: `Signed in as user ${ctx.userId}, ${ctx.role} of company ${ctx.orgId} (${ctx.tier} tier).` }],
      // The request id stays out: it is for logs, not for the model.
      structuredContent: { userId: ctx.userId, orgId: ctx.orgId, role: ctx.role, tier: ctx.tier },
    }),
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List my company's members (admins only)",
      description:
        "List the people in the signed-in user's company, with their name, email and role. " +
        "Only company admins may use it; for anyone else it returns a 403 'admins only' error.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ members: z.array(memberSchema) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      // The role comes from D1 on this very request (see src/tenant.ts), not from the token.
      if (ctx.role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "403 Forbidden: only company admins can list members. Ask an admin of your company.",
            },
          ],
        };
      }

      // The company id comes from the tenant context, so this can only ever read the caller's own company.
      const { results } = await db
        .prepare(
          `select u."name" as name, u."email" as email, m."role" as role, m."createdAt" as joinedAt
           from "member" m join "user" u on u."id" = m."userId"
           where m."organizationId" = ? order by m."createdAt"`,
        )
        .bind(ctx.orgId)
        .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
      const members = results.map((row) => ({ ...row, joinedAt: new Date(row.joinedAt).toISOString() }));

      return {
        content: [
          { type: "text", text: `${members.length} member(s):\n${members.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join("\n")}` },
        ],
        structuredContent: { members },
      };
    },
  );
}
