// A small Events-capable MCP client for step 17, run against a deployed server.
//
// It signs up a throwaway company, connects the way Claude/ChatGPT do (OAuth
// with PKCE), copies the demo sales into that company (using the local
// .secrets.db-prod owner connection, as scripts/seed-my-company.mjs does), and
// walks step 15's events end to end:
//   server/discover, events/list, update_company_settings, create_order,
//   events/poll for order.created and sales.threshold_reached,
//   list_recent_events fallback, and a second company seeing none of them.
//
// Usage (from step-17-testing-and-observability):
//   npm run events:client
//   (set MCP_URL to another Worker's origin, or EVENTS_DB_FILE to another secrets file)
//
// No token, password, connection string or cookie is printed.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import pg from "pg";

const CONFIG = readFileSync(new URL("../cloudflare.config.ts", import.meta.url), "utf8");
const BASE = (process.env.MCP_URL ?? CONFIG.match(/BETTER_AUTH_URL:\s*bindings\.text\("([^"]+)"\)/)?.[1])?.replace(/\/$/, "");
if (!BASE) throw new Error("Set MCP_URL to the Worker's origin (for example https://learn-mcp-step-17.example.workers.dev).");

const MCP_URL = `${BASE}/mcp`;
const PROTOCOL_VERSION = "2026-07-28";
const REDIRECT_URI = "https://client.example/callback";
const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
const EVENTS_CLIENT = { extensions: { [EVENTS_EXTENSION]: {} } };
const SECRETS_FILE = process.env.EVENTS_DB_FILE
  ? resolve(process.env.EVENTS_DB_FILE)
  : fileURLToPath(new URL("../.secrets.db-prod", import.meta.url));

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

function cookiesFrom(response) {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}

async function postJson(path, body, cookie = "") {
  const response = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: BASE,
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  return { response, data: text ? JSON.parse(text) : null };
}

/** A new company's admin. The password is random and never printed. */
async function signUp(label) {
  const password = `${base64url(randomBytes(24))}-Aa1!`;
  const { response, data } = await postJson("/api/auth/sign-up/email", {
    name: `Events client ${label}`,
    email: `events-client-${label}-${randomUUID()}@example.com`,
    password,
  });
  return { userId: data.user.id, cookie: cookiesFrom(response) };
}

/** OAuth with PKCE, company choice, consent and token exchange. */
async function connect(cookie) {
  const { data: client } = await postJson("/api/auth/oauth2/register", {
    client_name: "Step 17 Events client",
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });

  const verifier = base64url(randomBytes(32));
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = new URL(`${BASE}/api/auth/oauth2/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
    scope: "openid profile email offline_access stockroom:read stockroom:write stockroom:admin stockroom:webhooks",
    state: "events-client-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: MCP_URL,
  }).toString();

  const authorized = await fetch(authorize, { headers: { cookie }, redirect: "manual" });
  let consentUrl;
  const location = authorized.headers.get("location");
  if (location) {
    consentUrl = new URL(location, BASE);
  } else {
    // The deployed Worker answers a JSON { redirect: true, url } instead of a 302.
    const data = await authorized.json().catch(() => ({}));
    check(typeof data.url === "string", `the authorize step returned ${authorized.status} without a redirect URL`);
    consentUrl = new URL(data.url, BASE);
  }

  if (consentUrl.pathname === "/select-company") {
    const companies = await fetch(`${BASE}/api/auth/organization/list`, { headers: { cookie } });
    const [first] = await companies.json();
    await postJson("/api/auth/organization/set-active", { organizationId: first.id }, cookie);
    const { data } = await postJson(
      "/api/auth/oauth2/continue",
      { postLogin: true, oauth_query: consentUrl.search.slice(1) },
      cookie,
    );
    consentUrl = new URL(data.url, BASE);
  }
  check(consentUrl.pathname === "/consent", `expected the consent page, got ${consentUrl.pathname}`);

  const { data: consent } = await postJson(
    "/api/auth/oauth2/consent",
    { accept: true, oauth_query: consentUrl.search.slice(1) },
    cookie,
  );
  const code = new URL(consent.url).searchParams.get("code");
  check(code, "the consent response did not include a code");

  const tokenResponse = await fetch(`${BASE}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: MCP_URL,
    }),
  });
  const tokens = await tokenResponse.json();
  check(tokenResponse.ok && tokens.access_token, "the token endpoint did not return an access token");
  return tokens.access_token;
}

/** One 2026-07-28 MCP request, declaring the Events extension like a client that supports it. */
async function mcp(token, method, params, name, capabilities = EVENTS_CLIENT) {
  const response = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "step-17-events-client", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": capabilities,
        },
      },
    }),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${method} returned ${response.status} with a non-JSON body`);
  }
  return { httpStatus: response.status, result: data.result, error: data.error };
}

async function callTool(token, name, args = {}) {
  let answer = await mcp(token, "tools/call", { name, arguments: args }, name);
  // This script plays a user who says yes when a tool asks for a confirmation (step 16).
  const sealed = answer.result?.isError ? answer.result.content[0].text.match(/confirmation_token: (\S+)$/)?.[1] : undefined;
  if (sealed) answer = await mcp(token, "tools/call", { name, arguments: { ...args, confirmation_token: sealed } }, name);
  check(answer.httpStatus === 200, `tools/call ${name} returned HTTP ${answer.httpStatus}`);
  check(!answer.error, `${name} failed: ${answer.error?.message ?? "unknown error"}`);
  check(!answer.result?.isError, `${name} returned an error: ${answer.result?.content?.[0]?.text ?? "unknown error"}`);
  return answer.result;
}

async function pollEvents(token, name, cursor) {
  const answer = await mcp(token, "events/poll", { name, arguments: {}, cursor });
  check(answer.httpStatus === 200, `events/poll ${name} returned HTTP ${answer.httpStatus}`);
  check(!answer.error, `events/poll ${name} failed: ${answer.error?.message ?? "unknown error"}`);
  return answer.result;
}

/** Copies the demo company's sales into a throwaway company, as scripts/seed-my-company.mjs does. */
async function seedCompany(orgId) {
  if (!existsSync(SECRETS_FILE)) {
    throw new Error(`${SECRETS_FILE} not found. Run npm run db:migrate:all -- .secrets.db-prod first, or set EVENTS_DB_FILE.`);
  }
  const connectionString = parseEnv(readFileSync(SECRETS_FILE, "utf8")).OWNER_DATABASE_URL;
  check(connectionString, `OWNER_DATABASE_URL is missing in ${SECRETS_FILE}.`);

  const tables = [
    "public.categories",
    "public.customers",
    "public.products",
    "public.orders",
    "public.order_items",
    "staging.flat_sales",
  ];
  const actAs = (client, company) => client.query("select set_config('app.tenant_id', $1, true)", [company]);
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    await client.query("begin");
    for (const table of tables) {
      await actAs(client, "org_demo");
      const { rows } = await client.query(`select to_jsonb(t) as row from ${table} as t where org_id = $1`, ["org_demo"]);
      await actAs(client, orgId);
      await client.query(
        `insert into ${table} select * from jsonb_populate_recordset(null::${table}, $1::jsonb) on conflict do nothing`,
        [JSON.stringify(rows.map(({ row }) => ({ ...row, org_id: orgId })))],
      );
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

async function main() {
  console.log(`Events client against ${MCP_URL}`);

  const admin = await signUp("a");
  const adminToken = await connect(admin.cookie);

  const discovered = await mcp(adminToken, "server/discover", {});
  check(discovered.result?.capabilities?.extensions?.[EVENTS_EXTENSION] !== undefined, "server/discover did not advertise Events");
  console.log("PASS server/discover advertises io.modelcontextprotocol/events");

  const listed = await mcp(adminToken, "events/list", {});
  check(!listed.error, `events/list failed: ${listed.error?.message ?? "unknown error"}`);
  const names = (listed.result?.events ?? []).map((event) => event.name);
  check(names.includes("order.created") && names.includes("sales.threshold_reached"), `events/list returned ${names.join(", ")}`);
  for (const event of listed.result.events) {
    check(event.delivery.includes("poll") && event.delivery.includes("webhook"), `${event.name} does not list poll and webhook`);
  }
  console.log(`PASS events/list shows ${names.join(" and ")} with poll and webhook delivery`);

  const who = await callTool(adminToken, "who_am_i");
  const orgId = who.structuredContent.orgId;
  await seedCompany(orgId);
  console.log("PASS seeded the throwaway company with the demo sales");

  const threshold = 1000;
  const saved = await callTool(adminToken, "update_company_settings", {
    currency: "PKR",
    fiscal_year_start_month: 7,
    sales_threshold: threshold,
  });
  check(saved.structuredContent.settings.sales_threshold === threshold, "sales_threshold was not saved");
  console.log(`PASS update_company_settings set sales_threshold to ${threshold} PKR`);

  // Clients own their poll cursors: start now, trigger orders, then poll after the cursors.
  const orderStart = await pollEvents(adminToken, "order.created", null);
  const thresholdStart = await pollEvents(adminToken, "sales.threshold_reached", null);

  const planned = [
    { quantity: 2, orderTotal: 330, monthTotal: 330 },
    { quantity: 4, orderTotal: 660, monthTotal: 990 },
    { quantity: 1, orderTotal: 165, monthTotal: 1155 },
  ];
  const createdOrders = [];
  for (const plan of planned) {
    const created = await callTool(adminToken, "create_order", {
      customer: "Madina Cash & Carry",
      items: [{ product: "Sugar 1kg", quantity: plan.quantity }],
    });
    check(created.structuredContent.total === plan.orderTotal, `expected order total ${plan.orderTotal}, got ${created.structuredContent.total}`);
    createdOrders.push({ order: created.structuredContent, plan });
  }
  console.log("PASS create_order recorded three orders (month-to-date: 330, 990, 1155 PKR)");

  const orderPage = await pollEvents(adminToken, "order.created", orderStart.cursor);
  check(orderPage.events.length === 3, `expected 3 order.created events, got ${orderPage.events.length}`);
  for (const [index, event] of orderPage.events.entries()) {
    const expected = createdOrders[index];
    check(event.name === "order.created", `event ${index} was ${event.name}`);
    check(event.data.order_id === expected.order.order_id, `order.created ${index} has the wrong order_id`);
    check(event.data.total === expected.plan.orderTotal, `order.created ${index} has the wrong total`);
  }
  console.log("PASS events/poll returned the three order.created events in order");

  const thresholdPage = await pollEvents(adminToken, "sales.threshold_reached", thresholdStart.cursor);
  check(thresholdPage.events.length === 1, `expected 1 sales.threshold_reached event, got ${thresholdPage.events.length}`);
  const thresholdEvent = thresholdPage.events[0];
  const month = new Date().toISOString().slice(0, 7);
  check(thresholdEvent.name === "sales.threshold_reached", `wrong event name ${thresholdEvent.name}`);
  check(thresholdEvent.data.month === month, `expected month ${month}, got ${thresholdEvent.data.month}`);
  check(thresholdEvent.data.total === 1155 && thresholdEvent.data.threshold === threshold, `unexpected threshold payload ${JSON.stringify(thresholdEvent.data)}`);
  console.log(`PASS events/poll returned one sales.threshold_reached event: ${JSON.stringify(thresholdEvent.data)}`);

  const recent = await callTool(adminToken, "list_recent_events", { limit: 10 });
  const recentEvents = recent.structuredContent.events;
  const expectedIds = new Set([...orderPage.events, thresholdEvent].map((event) => event.eventId));
  check(recentEvents.length === 4 && recentEvents.every((event) => expectedIds.has(event.eventId)), "list_recent_events did not return the four polled events");
  check(recentEvents[0].name === "sales.threshold_reached", "list_recent_events is not newest first");
  const recentThreshold = await callTool(adminToken, "list_recent_events", { name: "sales.threshold_reached" });
  check(recentThreshold.structuredContent.events.length === 1 && recentThreshold.structuredContent.events[0].eventId === thresholdEvent.eventId, "name filter did not select the threshold event");
  console.log("PASS list_recent_events fallback returned the same four events, newest first, and filtered by name");

  const other = await signUp("b");
  const otherToken = await connect(other.cookie);
  const otherRecent = await callTool(otherToken, "list_recent_events", {});
  check(otherRecent.structuredContent.events.length === 0, "another company saw the first company's events in list_recent_events");
  const otherPoll = await pollEvents(otherToken, "order.created", "0");
  check(otherPoll.events.length === 0, "another company saw the first company's events in events/poll");
  console.log("PASS another company's list_recent_events and events/poll showed none of the first company's events");

  console.log("Events triggered and confirmed:");
  for (const event of [...orderPage.events, thresholdEvent]) {
    console.log(`  ${event.name}: ${JSON.stringify(event.data)} (eventId ${event.eventId})`);
  }
  console.log("All Events client checks passed.");
}

main().catch((error) => {
  console.error(`FAIL ${error.message}`);
  process.exitCode = 1;
});
