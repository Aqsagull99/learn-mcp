/**
 * Webhook safety and signing (step 15).
 *
 * The Worker checks callback URLs itself rather than trusting the platform to
 * block internal addresses: https only, a public host name (never localhost, an
 * IP address or a single-label internal name), and deliveries never
 * follow redirects. The same check runs again right before every delivery, in
 * case DNS or the URL changed since subscribe time.
 *
 * Signing follows the Standard Webhooks profile used by the MCP Events
 * extension: HMAC-SHA256 over "webhook-id.webhook-timestamp.body", keyed with
 * the base64-decoded bytes of the client's whsec_ secret.
 */

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".intranet",
  ".lan",
  ".home.arpa",
  ".corp",
  ".private",
];

const BLOCKED_HOSTS = new Set(["localhost", "metadata.google.internal"]);
const NO_IP_ADDRESS = "The callback URL must use a host name, not an IP address.";

/**
 * Checks a client-supplied callback URL. Only https, no embedded credentials,
 * and a public host name. IP addresses are all refused: a real webhook has a
 * name, and a list of private ranges always misses some way to write one.
 * new URL() has already turned forms such as 0x7f.1 into 127.0.0.1. Returns the parsed URL when it is safe.
 */
export function checkWebhookUrl(raw: string): UrlCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "The callback URL is not a valid URL." };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "The callback URL must use https." };
  if (url.username || url.password) return { ok: false, reason: "The callback URL must not contain a username or password." };

  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname) return { ok: false, reason: "The callback URL has no host." };

  if (hostname.startsWith("[") || hostname.includes(":")) {
    return { ok: false, reason: NO_IP_ADDRESS };
  }
  if (BLOCKED_HOSTS.has(hostname) || BLOCKED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    return { ok: false, reason: "The callback URL must not point to a local or private host." };
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
    return { ok: false, reason: NO_IP_ADDRESS };
  }
  // Single-label names are almost always intranet hosts; a public DNS name has a dot.
  if (!hostname.includes(".")) return { ok: false, reason: "The callback URL must use a public host name." };
  return { ok: true, url };
}

/**
 * Decodes a Standard Webhooks secret: "whsec_" followed by base64 of 24 to 64
 * random bytes. Null when the value is not a valid secret.
 */
export function decodeWebhookSecret(secret: string): Uint8Array | null {
  if (!secret.startsWith("whsec_")) return null;
  const body = secret.slice("whsec_".length);
  if (!body || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return null;
  const padded = body + "=".repeat((4 - (body.length % 4)) % 4);
  try {
    const text = atob(padded);
    if (text.length < 24 || text.length > 64) return null;
    return Uint8Array.from(text, (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

/** Standard Webhooks signature header value: "v1,<base64 HMAC-SHA256>". */
export async function signWebhook(secret: string, webhookId: string, timestamp: string, body: string): Promise<string> {
  const bytes = decodeWebhookSecret(secret);
  if (!bytes) throw new Error("Invalid webhook secret.");
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const message = new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
  let binary = "";
  for (const byte of signature) binary += String.fromCharCode(byte);
  return `v1,${btoa(binary)}`;
}

/** How long one webhook POST may take, its response body included. */
export const WEBHOOK_TIMEOUT_MS = 5_000;

/**
 * POSTs one signed body. Deliveries and the verification challenge both use it,
 * so neither can skip the signature, the timeout or the redirect refusal.
 */
export async function postSignedWebhook(
  target: { url: string; secret: string; subscriptionId: string },
  webhookId: string,
  body: string,
): Promise<Response> {
  const sentAt = Math.floor(Date.now() / 1000).toString();
  const signature = await signWebhook(target.secret, webhookId, sentAt, body);
  return fetch(target.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": webhookId,
      "webhook-timestamp": sentAt,
      "webhook-signature": signature,
      "X-MCP-Subscription-Id": target.subscriptionId,
    },
    body,
    // Never follow a redirect: it could point at an internal address that
    // bypassed the URL check.
    redirect: "manual",
    signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
  });
}

/** Why an endpoint failed verification: the Events spec's fixed categories, never the endpoint's own words. */
export type VerificationFailure = "challenge_failed" | "connection_refused" | "timeout" | "http_4xx" | "http_5xx";

const MAX_CHALLENGE_REPLY_BYTES = 4096;

/** Reads at most a few KB, so a hostile endpoint can't fill the Worker's memory. Null when it sends more. */
async function readSmallText(response: Response): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_CHALLENGE_REPLY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** Compares without stopping at the first difference, so timing reveals nothing about the nonce. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

/**
 * The verification handshake: asks the endpoint to echo a one-time nonce, which
 * proves its owner wants these events. Without it, anyone signed in could point
 * the server at a stranger's URL. Returns null when the endpoint proved it.
 */
export async function verifyWebhookEndpoint(target: { url: string; secret: string; subscriptionId: string }): Promise<VerificationFailure | null> {
  const challenge = crypto.randomUUID() + crypto.randomUUID();
  const webhookId = `msg_verification_${crypto.randomUUID().replaceAll("-", "")}`;
  let reply: string | null;
  try {
    const response = await postSignedWebhook(target, webhookId, JSON.stringify({ type: "verification", challenge }));
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status >= 500) return "http_5xx";
      return response.status >= 400 ? "http_4xx" : "challenge_failed";
    }
    reply = await readSmallText(response);
  } catch (error) {
    return (error as Error).name === "TimeoutError" ? "timeout" : "connection_refused";
  }
  try {
    const echoed = (JSON.parse(reply ?? "") as { challenge?: unknown } | null)?.challenge;
    return typeof echoed === "string" && sameText(echoed, challenge) ? null : "challenge_failed";
  } catch {
    return "challenge_failed";
  }
}
