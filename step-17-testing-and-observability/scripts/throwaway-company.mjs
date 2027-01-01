// Signs up a throwaway company on a deployed server and connects to it the way
// Claude and ChatGPT do (OAuth with PKCE), so the evals need nobody's real
// account. The company is empty: it has no orders, customers or policies.
//
// No token, password or cookie is printed or saved.

import { createHash, randomBytes, randomUUID } from "node:crypto";

const REDIRECT_URI = "https://client.example/callback";
const PROTOCOL_VERSION = "2026-07-28";

/** Returns an access token that can only read. */
export async function connectThrowawayCompany(base) {
  const post = async (path, body, cookie) => {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base, ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${path} returned ${response.status}`);
    return { response, data: await response.json() };
  };

  const signedUp = await post("/api/auth/sign-up/email", {
    name: "Evals",
    email: `evals-${randomUUID()}@example.com`,
    password: `${randomBytes(24).toString("base64url")}-Aa1!`,
  });
  const cookie = signedUp.response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");

  const { data: client } = await post("/api/auth/oauth2/register", {
    client_name: "Step 17 evals",
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code"],
    response_types: ["code"],
  });

  const verifier = randomBytes(32).toString("base64url");
  const authorize = new URL(`${base}/api/auth/oauth2/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
    // Read only: whatever the model chooses in the live part, the server refuses a write.
    scope: "openid stockroom:read",
    state: "evals",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: `${base}/mcp`,
  }).toString();
  const authorized = await fetch(authorize, { headers: { cookie }, redirect: "manual" });
  // The deployed Worker answers { url } as JSON instead of a 302.
  const next = authorized.headers.get("location") ?? (await authorized.json()).url;
  let page = new URL(next, base);

  if (page.pathname === "/select-company") {
    const [company] = await (await fetch(`${base}/api/auth/organization/list`, { headers: { cookie } })).json();
    await post("/api/auth/organization/set-active", { organizationId: company.id }, cookie);
    const { data } = await post("/api/auth/oauth2/continue", { postLogin: true, oauth_query: page.search.slice(1) }, cookie);
    page = new URL(data.url, base);
  }
  const { data: consent } = await post("/api/auth/oauth2/consent", { accept: true, oauth_query: page.search.slice(1) }, cookie);

  const answer = await fetch(`${base}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: new URL(consent.url).searchParams.get("code") ?? "",
      redirect_uri: REDIRECT_URI,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: `${base}/mcp`,
    }),
  });
  if (!answer.ok) throw new Error(`the token endpoint returned ${answer.status}`);
  return (await answer.json()).access_token;
}

/** The server's tool definitions, exactly as a client gets them. */
export async function listTools(base, token) {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/list",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "step-17-evals", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  if (!response.ok) throw new Error(`tools/list returned ${response.status}`);
  return (await response.json()).result.tools;
}
