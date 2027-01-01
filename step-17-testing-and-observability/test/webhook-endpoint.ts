import { vi } from "vitest";

/** Answers the verification challenge the way a willing endpoint does, and 200 to anything else. */
export function echoChallenge(init?: RequestInit): Response {
  const body = JSON.parse(String(init?.body ?? "{}")) as { type?: string; challenge?: string };
  return body.type === "verification" ? Response.json({ challenge: body.challenge }) : new Response(null, { status: 200 });
}

/** Runs one events/subscribe while the callback endpoint accepts the challenge. No request leaves the test. */
export async function withWillingEndpoint<T>(work: () => Promise<T>): Promise<T> {
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => echoChallenge(init));
  try {
    return await work();
  } finally {
    spy.mockRestore();
  }
}
