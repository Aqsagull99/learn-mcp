/// <reference types="vite/client" />
import { ProtocolError } from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "../src/auth";
import { withClient } from "../src/db";
import { errorCode, log, redact } from "../src/log";
import { hideUnexpectedErrors } from "../src/safe-errors";
import { seedSales } from "./fixture";
import { callOnce, companyOf, connect, mcp, ORIGIN, signUp } from "./oauth";

// No secret or personal detail in code, logs, errors or tool results, and the
// rotation steps in SECURITY.md work (step 16, risks 12 and 13).

afterEach(() => vi.restoreAllMocks());

/** Everything written to the console, by our code or by a library, while the work runs. */
async function loggedBy(work: () => Promise<unknown>): Promise<string> {
  const spies = (["debug", "log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
  await work();
  return spies
    .flatMap((spy) => spy.mock.calls)
    .map((args) => args.map((arg) => (arg instanceof Error ? `${arg.message} ${arg.stack}` : typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "))
    .join("\n");
}

describe("the code", () => {
  const sources = import.meta.glob<string>(["../src/**/*.ts", "../widgets/**/*.{ts,tsx}", "../scripts/*.mjs", "../cloudflare.config.ts"], { query: "?raw", import: "default", eager: true });

  it("holds no secret value", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(40);
    for (const [file, source] of Object.entries(sources)) {
      expect(source, file).not.toMatch(/postgres(ql)?:\/\/\w+:(?!password@)[^@\s$`"'{]+@/);
      expect(source, file).not.toMatch(/whsec_[A-Za-z0-9+/]{24}|\bnpg_\w{8}|\bnapi_\w{8}|BEGIN [A-Z ]*PRIVATE KEY|\beyJ[\w-]{20}/);
    }
  });

  it("writes logs only through src/log.ts", () => {
    for (const [file, source] of Object.entries(sources)) {
      if (file.startsWith("../src/") && file !== "../src/log.ts") expect(source, file).not.toMatch(/\bconsole\./);
    }
  });
});

describe("the log", () => {
  it("removes anything shaped like a secret or an email, and never keeps an error's text", async () => {
    const text = "Bearer abc.def eyJhbGciOi.eyJzdWIi.c2ln whsec_c2VjcmV0 postgresql://u:pw@host/db v1.payload-text.seal ali@example.com ok";
    expect(redact(text)).toBe(`${"[removed] ".repeat(6)}ok`);
    expect(await loggedBy(async () => log("test", { note: text }))).not.toMatch(/abc\.def|eyJ|whsec|pw@|payload|ali@/);
    expect(errorCode(Object.assign(new Error("password is hunter2"), { code: "28P01" }))).toBe("28P01");
    expect(errorCode(new TypeError("password is hunter2"))).toBe("TypeError");
    expect(errorCode(Object.assign(new Error("x"), { code: "a secret, with spaces", name: "also a secret" }))).toBe("unknown");
    expect(errorCode(null)).toBe("unknown");
  });
});

describe("unexpected errors", () => {
  it("reach neither the caller nor the log with their own text", async () => {
    // A stand-in for the SDK's server, which keeps the handlers it was given.
    const kept: Record<string, (...args: unknown[]) => Promise<any>> = {};
    const server = {
      registerTool: (name: string, _config: object, handler: never) => void (kept[name] = handler),
      server: { setRequestHandler: (method: string, ...rest: unknown[]) => void (kept[method] = rest.at(-1) as never) },
    };
    hideUnexpectedErrors(server as never, { orgId: "org_x", userId: "user_x", requestId: "req_x" });
    const broken = async () => {
      throw new Error("planted-detail at db.internal");
    };
    server.registerTool("broken_tool", {}, broken as never);
    server.server.setRequestHandler("broken/method", {}, broken);
    server.server.setRequestHandler("fine/refusal", async () => {
      throw new ProtocolError(-32602, "Our own words.");
    });

    let replies = "";
    const logs = await loggedBy(async () => {
      replies += JSON.stringify(await kept.broken_tool());
      replies += await kept["broken/method"]().catch((error: Error) => error.message);
    });
    expect(replies.match(/Something went wrong on the server/g)).toHaveLength(2);
    expect(replies).toContain("Reference: req_x");
    expect(logs).toContain('"requestId":"req_x"');
    expect(replies + logs).not.toContain("planted-detail");
    await expect(kept["fine/refusal"]()).rejects.toThrow("Our own words.");
  });

  it("don't show a database password when the login fails", async () => {
    const url = new URL(env.HYPERDRIVE.connectionString);
    url.password = "planted-wrong-password";
    let shown = "";
    const logs = await loggedBy(() => withClient(url.toString(), async () => null).catch((error) => (shown = errorCode(error))));
    expect(shown).not.toBe("");
    expect(shown + logs).not.toContain("planted-wrong-password");
  });

  it("don't show a background run's own error text", async () => {
    const { runProblem } = await import("../src/report-tools");
    vi.spyOn(env.SALES_REPORTS, "get").mockResolvedValue({ status: async () => ({ status: "errored", error: { name: "Error", message: "planted-run-detail" } }) } as never);
    let problem: string | null = "";
    const logs = await loggedBy(async () => (problem = await runProblem("any")));
    expect(problem).toBe("The background run stopped with an error.");
    expect(logs).not.toContain("planted-run-detail");
  });
});

describe("a whole session", () => {
  it("leaves no password, token, key, webhook secret or email in any log line or reply", async () => {
    const planted = { email: `planted-${crypto.randomUUID()}@example.com`, password: "planted-password-123456", webhook: `whsec_${btoa("planted-webhook-signing-key-0123")}` };
    const post = (path: string, body: object) =>
      exports.default.fetch(`${ORIGIN}/api/auth/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": "198.51.100.88" },
        body: JSON.stringify(body),
      });

    let replies = "";
    let token = "";
    const logs = await loggedBy(async () => {
      // Signing up twice and a wrong password: both make Better Auth write to the log.
      expect((await post("sign-up/email", { name: "Planted", ...planted })).status).toBe(200);
      await (await post("sign-up/email", { name: "Planted", ...planted })).text();
      await (await post("sign-in/email", { email: planted.email, password: "planted-password-wrong" })).text();

      const { userId, cookie } = await signUp("secrets");
      await seedSales(await companyOf(userId));
      token = await connect(cookie);
      for (const [tool, args] of [
        ["who_am_i", {}],
        ["list_orders", {}],
        ["list_orders", { from: planted.password }],
        ["remove_member", { email: planted.email }],
        ["get_company_settings", {}],
        ["describe_schema", {}],
      ] as const) {
        replies += JSON.stringify(await callOnce(token, tool, args)).replaceAll(planted.email, "(the caller's own argument)");
      }
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("no", { status: 500 }));
      const subscribed = await mcp(token, "events/subscribe", { name: "order.created", delivery: { url: "https://hooks.example.com/planted-path", secret: planted.webhook } });
      replies += await subscribed.text();
    });

    expect(logs).toContain('"event":"audit"');
    const secrets = { ...planted, wrong: "planted-password-wrong", token, auth: env.BETTER_AUTH_SECRET, confirm: env.CONFIRMATION_SECRET, db: new URL(env.HYPERDRIVE.connectionString).password };
    for (const [name, value] of Object.entries(secrets)) {
      expect(value.length, name).toBeGreaterThan(5);
      expect(logs.includes(value), `${name} in the logs`).toBe(false);
      expect(replies.includes(value), `${name} in a reply`).toBe(false);
    }
    expect(logs).not.toContain("planted-path");
    expect(logs).not.toMatch(/@example\.com/);
  });
});

describe("rotating BETTER_AUTH_SECRET", () => {
  it("needs the old signing key deleted after the new secret is set, as SECURITY.md says", async () => {
    const sign = (secret: string) =>
      createAuth({ database: env.DB, baseURL: env.BETTER_AUTH_URL, secret }).api.signJWT({ body: { payload: { sub: "user_rotation" } } });
    const next = "vitest-only-rotated-secret-0000000000";
    await sign(env.BETTER_AUTH_SECRET);
    await loggedBy(async () => {
      await expect(sign(next)).rejects.toThrow();
      await env.DB.prepare('delete from "jwks"').run();
      await expect(sign(next)).resolves.toHaveProperty("token");
      // Put back, so the order of the tests doesn't matter.
      await env.DB.prepare('delete from "jwks"').run();
    });
  });
});
