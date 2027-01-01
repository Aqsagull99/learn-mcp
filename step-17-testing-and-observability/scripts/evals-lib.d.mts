// Types for evals-lib.mjs, so test/evals.test.ts can use the same code as the script.
export interface ToolCall {
  name: string;
  input?: Record<string, unknown>;
}
export interface EvalCase {
  id: string;
  role: "manager" | "staff";
  prompt: string;
  /** Every acceptable first tool. Empty when the server has no data for the question. */
  tools: string[];
  args: Record<string, unknown>;
  widget: string | null;
  mayCall?: string[];
  mustSay?: string;
  note?: string;
}
export function matches(expected: unknown, actual: unknown): boolean;
export function grade(testCase: EvalCase, calls: ToolCall[]): { pass: boolean; reason: string };
