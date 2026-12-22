/**
 * Webhook safety and signing (step 15).
 *
 * The Worker checks callback URLs itself rather than trusting the platform to
 * block internal addresses: https only, a public host (never localhost, a
 * private/link-local IP or a single-label internal name), and deliveries never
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

function privateIPv4(a: number, b: number, c: number): boolean {
  return (
    a === 0 || // 0.0.0.0/8 "this network"
    a === 10 || // 10.0.0.0/8 private
    a === 127 || // 127.0.0.0/8 loopback
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 carrier-grade NAT
    (a === 169 && b === 254) || // 169.254.0.0/16 link-local / cloud metadata
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 private
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 IETF protocol assignments
    (a === 192 && b === 0 && c === 2) || // 192.0.2.0/24 documentation
    (a === 192 && b === 168) || // 192.168.0.0/16 private
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmarking
    (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 documentation
    (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 documentation
    a >= 224 // multicast, reserved and broadcast
  );
}

function isPrivateIPv4(text: string): boolean {
  const parts = text.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => Number(part));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return privateIPv4(octets[0], octets[1], octets[2]);
}

function isPrivateIPv6(raw: string): boolean {
  const host = raw.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "::" || host === "::1") return true;
  if (host.includes("%")) return true; // zone identifiers are link-local
  if (host.startsWith("fc") || host.startsWith("fd")) return true; // unique local fc00::/7
  if (/^fe[89ab]/.test(host)) return true; // link-local fe80::/10
  if (host.startsWith("ff")) return true; // multicast
  if (host.startsWith("64:ff9b:")) return true; // NAT64 can embed private IPv4
  if (host.startsWith("100:")) return true; // discard-only 100::/64
  if (host.startsWith("2001:db8")) return true; // documentation
  // IPv4-mapped addresses, in either dotted or hex form.
  const mapped = host.match(/^::ffff:(.+)$/);
  if (mapped) {
    const rest = mapped[1];
    if (rest.includes(".")) return isPrivateIPv4(rest);
    const groups = rest.split(":");
    if (groups.length === 2) {
      const high = parseInt(groups[0], 16);
      const low = parseInt(groups[1], 16);
      if (Number.isFinite(high) && Number.isFinite(low)) {
        return privateIPv4((high >> 8) & 255, high & 255, (low >> 8) & 255);
      }
    }
    return true;
  }
  return false;
}

/**
 * Checks a client-supplied callback URL. Only https, no embedded credentials,
 * and a public host name or IP. Returns the parsed URL when it is safe.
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
    if (isPrivateIPv6(hostname)) return { ok: false, reason: "The callback URL must not point to a private or local address." };
    return { ok: true, url };
  }
  if (BLOCKED_HOSTS.has(hostname) || BLOCKED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    return { ok: false, reason: "The callback URL must not point to a local or private host." };
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
    return isPrivateIPv4(hostname)
      ? { ok: false, reason: "The callback URL must not point to a private or local address." }
      : { ok: true, url };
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
