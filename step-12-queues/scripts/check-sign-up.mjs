// Checks that sign-up works on the deployed Worker: hashing a password is heavy,
// and the free plan limits CPU time per request. Creates throwaway test users
// with random passwords, and prints only the status, never a password or token.
// Usage: npm run check:sign-up
const origin = process.argv[2] ?? "https://learn-mcp-step-12.aqsa-gull-dev-ai99-210.workers.dev";

for (let i = 1; i <= 3; i++) {
  const started = Date.now();
  const response = await fetch(`${origin}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({
      name: `Check ${i}`,
      email: `check-${crypto.randomUUID()}@example.com`,
      password: crypto.randomUUID(),
    }),
  });
  const body = await response.text();
  // On failure, show the start of the error so it can be diagnosed.
  const detail = response.ok ? "ok" : body.replace(/\s+/g, " ").slice(0, 200);
  console.log(`sign-up ${i}: status ${response.status} in ${Date.now() - started} ms: ${detail}`);
}
