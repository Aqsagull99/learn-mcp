// The tool-choice evals: does Claude pick the right tool for a real question?
//
//   npm run evals                 both parts, through the Claude API (costs a little per run)
//   npm run evals -- --check      free: only checks the questions against the server's tool list
//   npm run evals -- --url <origin>   another server than the one in cloudflare.config.ts
//
// Part 1, choice only: the server's own tool definitions go to the Claude API
// with each question, and we look at which tool the model asks for. Nothing runs.
// Part 2, live: a few questions with the server attached through the MCP
// connector, which really runs the tools. Write tools are switched off, and the
// token can only read. The connector returns no widgets, so check those by hand
// (evals/results.md).
//
// Needs ANTHROPIC_API_KEY in .dev.vars (git-ignored) or in the environment.
// The results go to evals/results-automated.md.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { grade } from "./evals-lib.mjs";
import { connectThrowawayCompany, listTools } from "./throwaway-company.mjs";

const MODEL = "claude-opus-5-6";
const LIVE = ["best-month", "khyber-orders", "quiet-customers", "discount-12", "washing-clothes", "delivered-on-time"];

const args = process.argv.slice(2);
const config = readFileSync("cloudflare.config.ts", "utf8");
const base = (args.includes("--url") ? args[args.indexOf("--url") + 1] : config.match(/BETTER_AUTH_URL:\s*bindings\.text\("([^"]+)"\)/)?.[1])?.replace(/\/$/, "");
if (!base) throw new Error("Give the server's origin with --url.");

const { cases } = JSON.parse(readFileSync("evals/tool-choice.json", "utf8"));
const token = await connectThrowawayCompany(base);
const tools = await listTools(base, token);
const names = new Set(tools.map((tool) => tool.name));
const unknown = cases.flatMap((c) => [...c.tools, ...(c.mayCall ?? [])]).filter((name) => !names.has(name));
if (unknown.length) throw new Error(`The questions expect tools this server doesn't list: ${[...new Set(unknown)].join(", ")}`);
console.log(`${base}: ${tools.length} tools, ${cases.length} questions, and every expected tool exists.`);
if (args.includes("--check")) process.exit(0);

const apiKey = process.env.ANTHROPIC_API_KEY || (existsSync(".dev.vars") ? parseEnv(readFileSync(".dev.vars", "utf8")).ANTHROPIC_API_KEY : undefined);
if (!apiKey) {
  console.error("No ANTHROPIC_API_KEY, so nothing was sent to the Claude API. Without credits, do the pass by hand: evals/results.md.");
  process.exit(1);
}
const client = new Anthropic({ apiKey });
const usage = { input: 0, output: 0 };
const count = ({ usage: u }) => {
  usage.input += u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  usage.output += u.output_tokens;
};
/** An answer that was cut off or refused is a failed question, never a pass. */
const ended = (response) => response.stop_reason === "end_turn" || response.stop_reason === "tool_use";
const failed = (error) => {
  // A wrong key or an empty balance fails every question the same way, so stop at once.
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError || error instanceof Anthropic.BadRequestError) throw error;
  if (error instanceof Anthropic.APIError) return { pass: false, reason: `API error ${error.status ?? "(connection)"}` };
  throw error;
};

// ---------- Part 1: choice only ----------
const definitions = tools.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema }));
const choices = [];
for (const testCase of cases) {
  let called = "";
  let result;
  try {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 16000,
      // The tool list is the same for every question, so it is cached after the first.
      system: [{ type: "text", text: "You are a helpful assistant for a sales team. Use the tools when they help.", cache_control: { type: "ephemeral" } }],
      tools: definitions,
      messages: [{ role: "user", content: testCase.prompt }],
    });
    count(response);
    const calls = response.content.filter((block) => block.type === "tool_use");
    called = calls.map((call) => call.name).join(", ");
    result = ended(response) ? grade(testCase, calls) : { pass: false, reason: `stopped: ${response.stop_reason}` };
  } catch (error) {
    result = failed(error);
  }
  choices.push({ testCase, called, ...result });
  console.log(`${result.pass ? "pass" : "FAIL"}  ${testCase.id}${result.reason ? `: ${result.reason}` : ""}`);
}

// ---------- Part 2: live, read-only ----------
const readOnly = tools.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name);
const live = [];
for (const testCase of cases.filter((c) => LIVE.includes(c.id))) {
  let called = "";
  let reply = "";
  let result;
  try {
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ["mcp-client-2025-11-20"],
      mcp_servers: [{ type: "url", url: `${base}/mcp`, name: "stockroom", authorization_token: token }],
      // Everything off, then only the read-only tools on.
      tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom", default_config: { enabled: false }, configs: Object.fromEntries(readOnly.map((name) => [name, { enabled: true }])) }],
      messages: [{ role: "user", content: testCase.prompt }],
    });
    count(response);
    const calls = response.content.filter((block) => block.type === "mcp_tool_use");
    called = calls.map((call) => call.name).join(", ");
    reply = response.content.filter((block) => block.type === "text").map((block) => block.text).join(" ");
    result = ended(response) ? grade(testCase, calls) : { pass: false, reason: `stopped: ${response.stop_reason}` };
  } catch (error) {
    result = failed(error);
  }
  live.push({ testCase, called, reply, ...result });
  console.log(`${result.pass ? "pass" : "FAIL"}  live ${testCase.id}${result.reason ? `: ${result.reason}` : ""}`);
}

// ---------- The results table ----------
const cell = (text) => String(text).replace(/\s+/g, " ").replaceAll("|", "\\|");
const score = (rows) => `${rows.filter((row) => row.pass).length} of ${rows.length}`;
writeFileSync(
  "evals/results-automated.md",
  `# Automated eval results

Model \`${MODEL}\`, ${new Date().toISOString().slice(0, 10)}, server ${base}. Tokens: ${usage.input} in, ${usage.output} out.

## Choice only: ${score(choices)}

For a question with no data, this checks only that no wrong tool was called. What the app then says is checked by hand.

| Question | Expected | Called | Result |
| --- | --- | --- | --- |
${choices.map((r) => `| ${cell(r.testCase.prompt)} | ${r.testCase.tools.join(" or ") || "none"} | ${r.called || "none"} | ${r.pass ? "pass" : `fail: ${cell(r.reason)}`} |`).join("\n")}

## Live through the MCP connector, read-only: ${score(live)}

The company is a new, empty one, so the answers say there is nothing yet.

| Question | Called | Result | Reply (start) |
| --- | --- | --- | --- |
${live.map((r) => `| ${cell(r.testCase.prompt)} | ${r.called || "none"} | ${r.pass ? "pass" : `fail: ${cell(r.reason)}`} | ${cell(r.reply.slice(0, 200))} |`).join("\n")}
`,
);
console.log(`\nChoice ${score(choices)}, live ${score(live)}. Table: evals/results-automated.md`);
