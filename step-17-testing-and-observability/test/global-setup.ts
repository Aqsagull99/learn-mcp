// Runs in Node once per test run. The test branch itself is created in
// vitest.config.ts, because its connection string must be ready before the
// Workers runtime starts. This file's job is to delete it when the run ends.
import { deleteTestBranch } from "./neon-branch";

export default function setup() {
  return async function teardown() {
    const branchId = process.env.TEST_NEON_BRANCH_ID;
    if (!branchId) return;
    await deleteTestBranch(branchId);
    console.log("Test database branch deleted.");
  };
}
