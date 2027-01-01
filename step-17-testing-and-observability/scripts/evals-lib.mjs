// Grading for the tool-choice evals (evals/tool-choice.json). Kept apart from
// scripts/evals.mjs so test/evals.test.ts can check it: a grader that passes
// everything is worse than no eval.

/**
 * Does the actual value hold what we expect? Text matches part of the text,
 * ignoring case ("khyber" in "Khyber Wholesale"); a list must hold each expected
 * item, in any order; an object needs only the fields we name.
 */
export function matches(expected, actual) {
  if (typeof expected === "string") return typeof actual === "string" && actual.toLowerCase().includes(expected.toLowerCase());
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.every((item) => actual.some((other) => matches(item, other)));
  if (expected !== null && typeof expected === "object") {
    return actual !== null && typeof actual === "object" && Object.entries(expected).every(([key, value]) => matches(value, actual[key]));
  }
  return expected === actual;
}

/** Grades the tools a model chose for one case: calls is [{ name, input }], in order. */
export function grade(testCase, calls) {
  const [first] = calls;
  if (testCase.tools.length === 0) {
    const wrong = calls.find((call) => !(testCase.mayCall ?? []).includes(call.name));
    return wrong ? { pass: false, reason: `called ${wrong.name}, but the server has no data for this` } : { pass: true, reason: "" };
  }
  if (!first) return { pass: false, reason: "called no tool" };
  if (!testCase.tools.includes(first.name)) return { pass: false, reason: `called ${first.name}` };
  const wrongArgs = Object.keys(testCase.args).filter((key) => !matches(testCase.args[key], first.input?.[key]));
  // Only argument names and the model's own values for a made-up question: nothing private.
  if (wrongArgs.length) return { pass: false, reason: wrongArgs.map((key) => `${key} was ${JSON.stringify(first.input?.[key]) ?? "missing"}`).join("; ") };
  return { pass: true, reason: "" };
}
