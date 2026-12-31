import { env, exports } from "cloudflare:workers";
import { createAuth } from "../src/auth";
import { ALL_SCOPES } from "../src/scopes";

// Test helpers that walk through sign-in the way Claude or ChatGPT does.

export const ORIGIN = "http://localhost:8787";
const REDIRECT_URI = "https://client.example/callback";
const PROTOCOL_VERSION = "2026-07-28";
/** What a client asks for when it wants everything. */
export const FULL_SCOPE = "openid profile email offline_access stockroom:read stockroom:write stockroom:admin stockroom:webhooks";
let nextIp = 1;

/** A different address per call, so the sign-in rate limit doesn't interfere. */
const freshIp = () => `203.0.113.${nextIp++ % 250}`;

const cookiesFrom = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");

function toBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function postJson(path: string, body: unknown, cookie = "") {
  const response = await exports.default.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, cookie, "cf-connecting-ip": freshIp() },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} returned ${response.status}: ${text}`);
  return { response, data: JSON.parse(text) };
}

/** Signs a new user up, returning their id and session cookie. */
export async function signUp(name: string) {
  const { response, data } = await postJson("/api/auth/sign-up/email", {
    name,
    email: `${name}-${crypto.randomUUID()}@example.com`,
    password: `test-only-${name}-password`,
  });
  return { userId: data.user.id as string, cookie: cookiesFrom(response) };
}

/** The company a user's session starts in. */
export async function companyOf(userId: string): Promise<string> {
  const row = await env.DB.prepare('select "organizationId" from "member" where "userId" = ?')
    .bind(userId)
    .first<{ organizationId: string }>();
  if (!row) throw new Error("user has no company");
  return row.organizationId;
}

/**
 * The whole connection flow: register a client, authorize with PKCE, give
 * consent and exchange the code for an access token for /mcp.
 */
export async function connect(cookie: string, scope = FULL_SCOPE): Promise<string> {
  const { data: client } = await postJson("/api/auth/oauth2/register", {
    client_name: "Test client",
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });

  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = toBase64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
    scope,
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
  }).toString();

  const authorized = await exports.default.fetch(authorize, { headers: { cookie }, redirect: "manual" });
  await authorized.text();
  let consentUrl = new URL(authorized.headers.get("location") ?? "", ORIGIN);

  // Like a person on the select-company page: choose the first company, then continue.
  if (consentUrl.pathname === "/select-company") {
    const companies = await exports.default.fetch(`${ORIGIN}/api/auth/organization/list`, { headers: { cookie } });
    const [first] = (await companies.json()) as { id: string }[];
    await postJson("/api/auth/organization/set-active", { organizationId: first.id }, cookie);
    const { data } = await postJson(
      "/api/auth/oauth2/continue",
      { postLogin: true, oauth_query: consentUrl.search.slice(1) },
      cookie,
    );
    consentUrl = new URL(data.url, ORIGIN);
  }
  if (consentUrl.pathname !== "/consent") throw new Error(`expected the consent page, got ${consentUrl}`);

  const { data: consent } = await postJson(
    "/api/auth/oauth2/consent",
    { accept: true, oauth_query: consentUrl.search.slice(1) },
    cookie,
  );
  const code = new URL(consent.url).searchParams.get("code");
  if (!code) throw new Error(`no code in ${consent.url}`);

  const token = await exports.default.fetch(`${ORIGIN}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": freshIp() },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: `${ORIGIN}/mcp`,
    }),
  });
  const tokens = (await token.json()) as { access_token?: string };
  if (!tokens.access_token) throw new Error(`no access token: ${JSON.stringify(tokens)}`);
  return tokens.access_token;
}

/** The client capabilities of a client that supports MCP Tasks (step 14). */
export const TASKS_CLIENT = { extensions: { "io.modelcontextprotocol/tasks": {} } };

/** Sends one 2026-07-28 MCP request to /mcp with a bearer token, as a client with the given capabilities (none by default). */
export function mcp(token: string | null, method: string, params: Record<string, unknown>, name?: string, clientCapabilities: Record<string, unknown> = {}) {
  return exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.0" },
          "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
        },
      },
    }),
  });
}

/** A token signed with this server's own key. Changing one claim shows what that claim alone does. */
export async function signToken(claims: Record<string, unknown>): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const auth = createAuth({ database: env.DB, baseURL: env.BETTER_AUTH_URL, secret: env.BETTER_AUTH_SECRET });
  const payload = { iss: `${ORIGIN}/api/auth`, aud: `${ORIGIN}/mcp`, azp: "test-client", scope: ALL_SCOPES.join(" "), iat: now, exp: now + 600, ...claims };
  return (await auth.api.signJWT({ body: { payload } })).token;
}

/**
 * Calls one tool as a user who says yes: if the tool asks for a confirmation
 * (step 16), the call is sent again with its token. test/confirm.test.ts tests
 * the asking and the refusals, with callOnce.
 */
export async function callTool(token: string, name: string, args: Record<string, unknown> = {}) {
  const first = await callOnce(token, name, args);
  const sealed = first.isError && !("confirmation_token" in args) ? first.content[0].text.match(/confirmation_token: (\S+)$/)?.[1] : undefined;
  return sealed ? callOnce(token, name, { ...args, confirmation_token: sealed }) : first;
}

/** Calls one tool once and returns its result. */
export async function callOnce(token: string, name: string, args: Record<string, unknown> = {}) {
  const response = await mcp(token, "tools/call", { name, arguments: args }, name);
  const text = await response.text();
  if (response.status !== 200) throw new Error(`tools/call ${name} returned ${response.status}: ${text}`);
  // `any` because each tool returns a different shape; the tests check the fields they need.
  return JSON.parse(text).result as { isError?: boolean; content: { text: string }[]; structuredContent?: any };
}

/**
 * Sends one request as a client that supports MCP Tasks (step 14) and returns
 * the JSON-RPC answer: its result, or its error.
 */
export async function asTasksClient(token: string, method: string, params: Record<string, unknown>, clientCapabilities: Record<string, unknown> = TASKS_CLIENT) {
  const name = typeof params.name === "string" ? params.name : typeof params.taskId === "string" ? params.taskId : undefined;
  const response = await mcp(token, method, params, name, clientCapabilities);
  const text = await response.text();
  try {
    // `any` because each method answers with a different shape; the tests check the fields they need.
    return { httpStatus: response.status, ...(JSON.parse(text) as { result?: any; error?: { code: number; message: string; data?: unknown } }) };
  } catch {
    throw new Error(`${method} returned ${response.status}: ${text}`);
  }
}
