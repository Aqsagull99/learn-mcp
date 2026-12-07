import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadata } from "../src/auth";

const CHATGPT_DOC = "https://chatgpt.com/oauth/client.json";

/** Replaces the real network with one fixed answer, and records what was sent. */
function answerWith(status: number, headers: Record<string, string> = {}) {
  const body = status === 200 ? JSON.stringify({ client_id: CHATGPT_DOC }) : null;
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body, { status, headers }));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("fetching a client's metadata document (CIMD)", () => {
  it("returns the document when the host answers 200", async () => {
    answerWith(200);
    const response = await fetchClientMetadata(CHATGPT_DOC);
    expect(response.status).toBe(200);
  });

  // Every redirect is refused: following one could lead the server to a host we never allowed.
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect`, async () => {
      answerWith(status, { location: "https://evil.example/client.json" });
      await expect(fetchClientMetadata(CHATGPT_DOC)).rejects.toThrow("must not redirect");
    });
  }

  it("lets 304 Not Modified through, so the plugin can reuse its cached copy", async () => {
    const fetchSpy = answerWith(304, { etag: '"v1"' });
    const response = await fetchClientMetadata(CHATGPT_DOC, { headers: { "If-None-Match": '"v1"' } });

    expect(response.status).toBe(304);
    // The plugin's revalidation header reached the host unchanged.
    const sent = fetchSpy.mock.calls[0][0] as Request;
    expect(sent.headers.get("if-none-match")).toBe('"v1"');
  });

  it("never follows redirects itself", async () => {
    const fetchSpy = answerWith(200);
    await fetchClientMetadata(CHATGPT_DOC);
    expect((fetchSpy.mock.calls[0][0] as Request).redirect).toBe("manual");
  });

  it("refuses a host that is not Claude or ChatGPT, without calling it", async () => {
    const fetchSpy = answerWith(200);
    await expect(fetchClientMetadata("https://evil.example/client.json")).rejects.toThrow("not allowed");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses plain http and non-standard ports on an allowed host", async () => {
    const fetchSpy = answerWith(200);
    await expect(fetchClientMetadata("http://chatgpt.com/oauth/client.json")).rejects.toThrow("not allowed");
    await expect(fetchClientMetadata("https://chatgpt.com:8443/oauth/client.json")).rejects.toThrow("not allowed");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
