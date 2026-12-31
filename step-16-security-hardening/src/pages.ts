// The three small pages a person sees while connecting Claude or ChatGPT.
// Each page sends the signed OAuth query from its own URL back to Better Auth
// as `oauth_query`, so the sign-in flow resumes where it started.
import { SCOPE_LABELS } from "./scopes";

const STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 26rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { font-size: 1.4rem; } label { display: block; margin-top: .8rem; }
  input, button { width: 100%; box-sizing: border-box; padding: .55rem; font-size: 1rem; margin-top: .25rem; }
  button { margin-top: 1rem; cursor: pointer; } .secondary { background: none; border: 1px solid; }
  .error { color: #c0392b; min-height: 1.5rem; } .muted { opacity: .75; font-size: .9rem; }
  .company { text-align: left; }`;

// Shared by every page: post JSON with the signed query, then follow the redirect.
const SCRIPT = `
  const oauthQuery = location.search.slice(1);
  const errorBox = () => document.getElementById("error");
  async function send(path, body) {
    errorBox().textContent = "";
    const response = await fetch("/api/auth" + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, oauth_query: oauthQuery }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) { errorBox().textContent = data.message || "Something went wrong. Please try again."; return null; }
    if (data.url) { location.href = data.url; return null; }
    return data;
  }`;

function page(title: string, body: string, script: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · Stockroom</title>
<style>${STYLE}</style></head><body>${body}<p id="error" class="error" role="alert"></p>
<script>${SCRIPT}${script}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Only our own script and styles may run, and no other site may frame the page.
      "content-security-policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

export function signInPage(): Response {
  return page(
    "Sign in",
    `<h1>Sign in to Stockroom</h1>
<p class="muted">Sign in to connect your AI assistant to your Stockroom sales data.</p>
<form id="form">
  <label id="name-label" hidden>Your name<input id="name" autocomplete="name"></label>
  <label>Email<input id="email" type="email" required autocomplete="email"></label>
  <label>Password (at least 12 characters)<input id="password" type="password" required minlength="12" autocomplete="current-password"></label>
  <button id="submit">Sign in</button>
</form>
<button id="toggle" class="secondary">New here? Create an account</button>`,
    `
  let creating = false;
  document.getElementById("toggle").onclick = () => {
    creating = !creating;
    document.getElementById("name-label").hidden = !creating;
    document.getElementById("name").required = creating;
    document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
    document.getElementById("toggle").textContent = creating ? "I already have an account" : "New here? Create an account";
  };
  document.getElementById("form").onsubmit = async (event) => {
    event.preventDefault();
    const email = document.getElementById("email").value;
    const password = document.getElementById("password").value;
    const name = document.getElementById("name").value;
    await (creating ? send("/sign-up/email", { name, email, password }) : send("/sign-in/email", { email, password }));
  };`,
  );
}

export function selectCompanyPage(): Response {
  return page(
    "Choose a company",
    `<h1>Choose a company</h1>
<p class="muted">Your AI assistant will work with this company's sales data.</p>
<div id="companies">Loading…</div>`,
    `
  (async () => {
    const response = await fetch("/api/auth/organization/list");
    const companies = response.ok ? await response.json() : [];
    const box = document.getElementById("companies");
    box.textContent = companies.length ? "" : "You don't belong to a company yet.";
    for (const company of companies) {
      const button = document.createElement("button");
      button.className = "company";
      button.textContent = company.name;
      button.onclick = async () => {
        const chosen = await fetch("/api/auth/organization/set-active", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ organizationId: company.id }),
        });
        if (!chosen.ok) { errorBox().textContent = "You can't choose that company."; return; }
        await send("/oauth2/continue", { postLogin: true });
      };
      box.append(button);
    }
  })();`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access",
    `<h1>Allow access?</h1>
<p><strong id="client">An app</strong> wants to use Stockroom as you, in the company you chose. It will be able to:</p>
<ul id="permissions"></ul>
<p>You will be sent to: <strong id="destination">an unknown address</strong></p>
<p id="local" class="error" hidden>This address is a program on your own computer. Allow only if you started that program yourself.</p>
<p class="muted">The app's name is what it says about itself, so check the address too. Allow only if you just started connecting it.</p>
<button id="allow">Allow</button>
<button id="deny" class="secondary">Deny</button>`,
    `
  // Shown from the signed request: if anyone edits it, the server refuses the Allow button.
  const asked = new URLSearchParams(location.search);
  const labels = ${JSON.stringify(SCOPE_LABELS)};
  for (const scope of (asked.get("scope") || "").split(" ")) {
    if (!labels[scope]) continue;
    const item = document.createElement("li");
    item.textContent = labels[scope];
    document.getElementById("permissions").append(item);
  }
  try {
    const target = new URL(asked.get("redirect_uri"));
    // An app link such as cursor:// has no website, so show the whole link.
    const web = target.protocol === "https:" || target.protocol === "http:";
    document.getElementById("destination").textContent = web ? target.host : target.href;
    document.getElementById("local").hidden = !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);
  } catch {}
  (async () => {
    const clientId = new URLSearchParams(location.search).get("client_id");
    const response = await fetch("/api/auth/oauth2/public-client?client_id=" + encodeURIComponent(clientId || ""));
    if (response.ok) {
      const client = await response.json();
      // textContent, never innerHTML: the name comes from the client and is not trusted.
      if (client.client_name) document.getElementById("client").textContent = client.client_name;
    }
  })();
  document.getElementById("allow").onclick = () => send("/oauth2/consent", { accept: true });
  document.getElementById("deny").onclick = () => send("/oauth2/consent", { accept: false });`,
  );
}

/**
 * Where an invited person accepts. It needs a signed-in browser session, so it
 * signs the person in first if needed, then posts to /accept-invitation on
 * this site (src/index.ts). The server checks everything again there.
 */
export function acceptInvitationPage(): Response {
  return page(
    "Join a company",
    `<h1>Join a company on Stockroom</h1>
<p class="muted">Sign in with the email address the invitation was for, then accept.</p>
<form id="signin" hidden>
  <label>Email<input id="email" type="email" required autocomplete="email"></label>
  <label>Password<input id="password" type="password" required autocomplete="current-password"></label>
  <button>Sign in</button>
</form>
<div id="accept" hidden>
  <p>Signed in as <strong id="who"></strong>.</p>
  <button id="go">Accept the invitation</button>
</div>
<p id="done" role="status"></p>`,
    `
  const invitationId = new URLSearchParams(location.search).get("id") || "";
  async function show() {
    const response = await fetch("/api/auth/get-session");
    const session = response.ok ? await response.json() : null;
    document.getElementById("signin").hidden = Boolean(session);
    document.getElementById("accept").hidden = !session;
    // textContent, never innerHTML.
    if (session) document.getElementById("who").textContent = session.user.email;
  }
  document.getElementById("signin").onsubmit = async (event) => {
    event.preventDefault();
    errorBox().textContent = "";
    const response = await fetch("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: document.getElementById("email").value, password: document.getElementById("password").value }),
    });
    if (!response.ok) { errorBox().textContent = "That email and password didn't work."; return; }
    await show();
  };
  document.getElementById("go").onclick = async () => {
    errorBox().textContent = "";
    const response = await fetch("/accept-invitation", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invitationId }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) { errorBox().textContent = data.message || "Something went wrong. Please try again."; return; }
    document.getElementById("accept").hidden = true;
    document.getElementById("done").textContent = data.message;
  };
  show();`,
  );
}
