// A small Tasks-capable MCP client for step 17, run against a deployed server.
//
// It signs up two throwaway companies, connects the way Claude/ChatGPT do
// (OAuth with PKCE), and walks the Tasks extension end to end:
//   server/discover, generate_sales_report, tasks/get, input_required,
//   tasks/update (yes and no), tasks/cancel, and cross-company refusals.
//
// Usage (from step-17-testing-and-observability):
//   npm run tasks:client
//   (set MCP_URL to another Worker's origin to test it instead)
//
// No token, password or cookie is printed.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const CONFIG = readFileSync(new URL("../cloudflare.config.ts", import.meta.url), "utf8");
const BASE = (process.env.MCP_URL ?? CONFIG.match(/BETTER_AUTH_URL:\s*bindings\.text\("([^"]+)"\)/)?.[1])?.replace(/\/$/, "");
if (!BASE) throw new Error("Set MCP_URL to the Worker's origin (for example https://learn-mcp-step-17.example.workers.dev).");

const MCP_URL = `${BASE}/mcp`;
const PROTOCOL_VERSION = "2026-07-28";
const REDIRECT_URI = "https://client.example/callback";
const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const CONFIRM_KEY = "confirm_size";
const TASKS_CLIENT = { extensions: { [TASKS_EXTENSION]: {} } };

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
    name: `Tasks client ${label}`,
    email: `tasks-client-${label}-${randomUUID()}@example.com`,
    password,
  });
  return { userId: data.user.id, cookie: cookiesFrom(response) };
}

/** OAuth with PKCE, company choice, consent and token exchange. */
async function connect(cookie) {
  const { data: client } = await postJson("/api/auth/oauth2/register", {
    client_name: "Step 17 Tasks client",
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
    state: "tasks-client-state",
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

/** One 2026-07-28 MCP request with the given client capabilities. */
async function mcp(token, method, params, name, capabilities = TASKS_CLIENT) {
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
          "io.modelcontextprotocol/clientInfo": { name: "step-17-tasks-client", version: "1.0.0" },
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

async function tasksCall(token, method, params) {
  const name = typeof params.name === "string" ? params.name : typeof params.taskId === "string" ? params.taskId : undefined;
  return mcp(token, method, params, name);
}

async function startReport(token, args) {
  const started = await tasksCall(token, "tools/call", { name: "generate_sales_report", arguments: args });
  check(!started.error, `generate_sales_report failed: ${started.error?.message ?? "unknown error"}`);
  check(started.result?.resultType === "task", "a Tasks client did not receive a task handle");
  check(started.result.status === "working", `expected working, got ${started.result.status}`);
  return started.result.taskId;
}

async function getTask(token, taskId) {
  return tasksCall(token, "tasks/get", { taskId });
}

async function untilStatus(token, taskId, wanted, onWorking, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    const answer = await getTask(token, taskId);
    check(!answer.error, `tasks/get failed: ${answer.error?.message ?? "unknown error"}`);
    last = answer.result;
    if (last.status === "working" && onWorking) onWorking(last);
    if (wanted.includes(last.status)) return last;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`task ${taskId} never reached ${wanted.join(" or ")}; last status was ${last?.status}`);
}

async function main() {
  console.log(`Tasks client against ${MCP_URL}`);

  const admin = await signUp("a");
  const adminToken = await connect(admin.cookie);
  const discovered = await tasksCall(adminToken, "server/discover", {});
  check(discovered.result?.capabilities?.extensions?.[TASKS_EXTENSION] !== undefined, "server/discover did not advertise Tasks");
  console.log("PASS server/discover advertises io.modelcontextprotocol/tasks");

  // A one-year report: working -> completed.
  const yearTask = await startReport(adminToken, { year: 2026 });
  console.log(`PASS tools/call returned a task handle (${yearTask})`);
  let firstProgress = null;
  let laterProgress = null;
  const yearDone = await untilStatus(adminToken, yearTask, ["completed", "failed"], (working) => {
    const message = working.statusMessage ?? "";
    if (!firstProgress && /\d+ of 12 months read/.test(message)) {
      firstProgress = message;
      console.log(`PASS tasks/get showed working progress: ${message}`);
    } else if (!laterProgress && /[1-9]\d* of 12 months read/.test(message) && message !== firstProgress) {
      laterProgress = message;
      console.log(`PASS tasks/get showed progress advancing: ${message}`);
    }
  });
  check(firstProgress !== null, "tasks/get never showed a working status");
  check(yearDone.status === "completed", `2026 task ended ${yearDone.status}`);
  check(yearDone.resultType === "complete", `completed task has resultType ${yearDone.resultType}`);
  check(yearDone.result?.structuredContent?.status === "awaiting_approval", "the completed report is not awaiting approval");
  console.log("PASS tasks/get followed the task to a completed 2026 report awaiting approval");

  // An 18-month report: input_required, then tasks/update accepts.
  const yesTask = await startReport(adminToken, { from: "2025-03", months: 18 });
  const waiting = await untilStatus(adminToken, yesTask, ["input_required", "failed"]);
  check(waiting.status === "input_required", `large task ended ${waiting.status}`);
  check(waiting.inputRequests?.[CONFIRM_KEY]?.params?.message?.includes("18 months of orders"), "the size question is missing");
  console.log("PASS tasks/get showed input_required with the 18-month size question");

  const accepted = await tasksCall(adminToken, "tasks/update", {
    taskId: yesTask,
    inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } },
  });
  check(!accepted.error, `tasks/update (accept) failed: ${accepted.error?.message ?? "unknown error"}`);
  const yesDone = await untilStatus(adminToken, yesTask, ["completed", "failed"]);
  check(yesDone.status === "completed", `accepted large task ended ${yesDone.status}`);
  check(yesDone.result?.structuredContent?.months_read === 18, "the accepted report did not read 18 months");
  console.log("PASS tasks/update accepted the size question and the 18-month report completed");

  // An 18-month report: input_required, then tasks/update declines.
  const noTask = await startReport(adminToken, { from: "2025-03", months: 18 });
  await untilStatus(adminToken, noTask, ["input_required", "failed"]);
  const declined = await tasksCall(adminToken, "tasks/update", {
    taskId: noTask,
    inputResponses: { [CONFIRM_KEY]: { action: "decline" } },
  });
  check(!declined.error, `tasks/update (decline) failed: ${declined.error?.message ?? "unknown error"}`);
  const noDone = await untilStatus(adminToken, noTask, ["cancelled", "failed", "completed"]);
  check(noDone.status === "cancelled", `declined task ended ${noDone.status}`);
  check(noDone.statusMessage?.includes("You chose not to run"), "the declined task has no decline reason");
  console.log("PASS tasks/update declined the size question and the task was cancelled");

  // Cancel a task while it waits for input.
  const cancelTask = await startReport(adminToken, { from: "2025-03", months: 18 });
  await untilStatus(adminToken, cancelTask, ["input_required", "failed"]);
  const cancelled = await tasksCall(adminToken, "tasks/cancel", { taskId: cancelTask });
  check(!cancelled.error, `tasks/cancel failed: ${cancelled.error?.message ?? "unknown error"}`);
  const cancelDone = await untilStatus(adminToken, cancelTask, ["cancelled", "failed", "completed"]);
  check(cancelDone.status === "cancelled", `cancelled task ended ${cancelDone.status}`);
  console.log(`PASS tasks/cancel stopped the task and tasks/get showed cancelled (${cancelTask})`);

  // Another company cannot read, answer or cancel the first company's task.
  const other = await signUp("b");
  const otherToken = await connect(other.cookie);
  const liveTask = await startReport(adminToken, { from: "2025-03", months: 18 });
  await untilStatus(adminToken, liveTask, ["input_required", "failed"]);
  const unknown = await getTask(otherToken, randomUUID());
  const otherGet = await getTask(otherToken, liveTask);
  const otherUpdate = await tasksCall(otherToken, "tasks/update", {
    taskId: liveTask,
    inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } },
  });
  const otherCancel = await tasksCall(otherToken, "tasks/cancel", { taskId: liveTask });
  for (const [label, answer] of [["tasks/get", otherGet], ["tasks/update", otherUpdate], ["tasks/cancel", otherCancel]]) {
    check(answer.error?.code === -32602, `${label} from another company was not refused with -32602`);
    check(answer.error?.message === unknown.error?.message, `${label} did not answer like an unknown task`);
  }
  const stillWaiting = await getTask(adminToken, liveTask);
  check(stillWaiting.result?.status === "input_required", "the other company's attempts changed the task");
  await tasksCall(adminToken, "tasks/cancel", { taskId: liveTask });
  console.log("PASS another company's tasks/get, tasks/update and tasks/cancel answered like an unknown task");

  console.log("All Tasks client checks passed.");
}

main().catch((error) => {
  console.error(`FAIL ${error.message}`);
  process.exitCode = 1;
});
