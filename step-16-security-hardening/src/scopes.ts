import { type McpServer, requireScopes, type ScopeChallengeHandler } from "@modelcontextprotocol/server";

/**
 * What a connected app may do, as OAuth scopes inside its token.
 *
 * A scope limits the APP: "this connection may only read". The person's role
 * limits the PERSON: "Sara is an admin". A call needs both. requireScopes only
 * looks at the token, which was signed up to an hour ago, so an admin tool
 * still checks ctx.role, which the tenant module reads from D1 on every request.
 */
export const SCOPES = {
  read: "stockroom:read",
  write: "stockroom:write",
  admin: "stockroom:admin",
  webhooks: "stockroom:webhooks",
} as const;

export const ALL_SCOPES = Object.values(SCOPES);

/** What each scope means, in the words the consent page shows. */
export const SCOPE_LABELS: Record<string, string> = {
  [SCOPES.read]: "Read your company's orders, sales, reports and policies",
  [SCOPES.write]: "Record orders, change your draft order and start reports",
  [SCOPES.admin]: "If you are an admin: manage members, settings and policies, import orders and approve reports",
  [SCOPES.webhooks]: "Send your company's order events to a web address the app chooses",
  offline_access: "Stay connected without asking you to sign in each time",
};

/**
 * The check each tool declares as its `scopeChallenge`. The SDK runs it before
 * the tool and answers 403 insufficient_scope, naming the scopes to ask for.
 * Read is always named too, so a client that asks again never loses it.
 */
export const NEEDS = {
  read: requireScopes(SCOPES.read),
  write: requireScopes(SCOPES.read, SCOPES.write),
  admin: requireScopes(SCOPES.read, SCOPES.admin),
  webhooks: requireScopes(SCOPES.read, SCOPES.webhooks),
} satisfies Record<string, ScopeChallengeHandler>;

/** Tasks and Events are methods, not tools, so they can't declare a scopeChallenge of their own. */
const METHOD_NEEDS: Partial<Record<string, ScopeChallengeHandler>> = {
  "tasks/get": NEEDS.read,
  "tasks/update": NEEDS.write,
  "tasks/cancel": NEEDS.write,
  "events/list": NEEDS.read,
  "events/poll": NEEDS.read,
  "events/subscribe": NEEDS.webhooks,
  "events/unsubscribe": NEEDS.webhooks,
};

/**
 * Adds the methods above to the server's own scope check, which covers only
 * tools, resources and prompts. The SDK calls this property for every request;
 * test/scopes.test.ts fails if an SDK update changes that.
 */
export function requireMethodScopes(server: McpServer): void {
  const builtIn = server.resolveScopeChallenge;
  server.resolveScopeChallenge = async (context) => (await METHOD_NEEDS[context.request.method]?.(context)) ?? builtIn(context);
}

/**
 * For the tools that show a widget: registerAppTool's types have no
 * scopeChallenge field, so this passes it a server that adds one.
 */
export function withScope(server: McpServer, scopeChallenge: ScopeChallengeHandler): Pick<McpServer, "registerTool"> {
  const registerTool = (name: string, config: object, callback: never) => server.registerTool(name, { ...config, scopeChallenge }, callback);
  // registerTool has several overloads, and a plain function can't match them all.
  return { registerTool: registerTool as unknown as McpServer["registerTool"] };
}

/**
 * The request as the MCP handler gets it. The token's job ends once it is
 * checked, and tools can read request headers, so the credentials come out
 * here: no tool can pass a user's token on to another service.
 */
export function withoutCredentials(request: Request): Request {
  const headers = new Headers(request.headers);
  for (const name of ["authorization", "dpop", "cookie"]) headers.delete(name);
  return new Request(request, { headers });
}
