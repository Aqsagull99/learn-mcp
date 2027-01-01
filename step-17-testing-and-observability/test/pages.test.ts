// The pages a person sees while connecting an app (src/pages.ts): sign in,
// choose a company, allow access, accept an invitation. They run in a browser
// with the person's session, so two things must hold on every one of them: no
// other site can show the page inside its own, and text that came from outside
// (an app's name, an email, an error) is only ever text, never markup.
//
// The Workers runtime has no browser, so this checks what the server sends, not
// what a browser does with it. Instruction 8 opens the real pages in one.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ORIGIN } from "./oauth";

const PAGES = ["/sign-in", "/select-company", "/consent", "/accept-invitation"];
const open = (path: string) => exports.default.fetch(`${ORIGIN}${path}`);

describe.each(PAGES)("the page %s", (path) => {
  it("can't be framed, cached or used to load anything from another site", async () => {
    const response = await open(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    // The page's address carries the signed sign-in request, so it must not leak to another site.
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");

    const rules = (response.headers.get("content-security-policy") ?? "").split(";").map((rule) => rule.trim());
    for (const rule of ["default-src 'none'", "connect-src 'self'", "form-action 'self'", "frame-ancestors 'none'", "base-uri 'none'"]) {
      expect(rules).toContain(rule);
    }
  });

  it("puts text into the page only as text", async () => {
    // Without the script's own comment lines: one of them says "never innerHTML".
    const html = (await (await open(path)).text()).replace(/^\s*\/\/.*$/gm, "");
    expect(html).toContain("textContent");
    expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
  });
});

it("never copies anything from the address into the page it sends", async () => {
  const attack = `<img src=x onerror=alert(1)>`;
  for (const path of PAGES) {
    const query = new URLSearchParams({ client_id: attack, scope: attack, redirect_uri: attack, id: attack, state: attack });
    const html = await (await open(`${path}?${query}`)).text();
    // The same bytes as without the query: the page's own script reads it, as text.
    expect(html).toBe(await (await open(path)).text());
  }
});
