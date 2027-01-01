// Creates a Hyperdrive config from a git-ignored request file. You run it
// yourself, in your own terminal, because the file holds a database password.
//
// Usage: node scripts/create-hyperdrive.mjs hyperdrive.json [--dry-run]
//
// It exists because quoting JSON on a Windows command line is easy to get
// wrong. Node passes the request to cf as one argument, with no shell between.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const [file, ...flags] = process.argv.slice(2);
if (!file) {
  console.error("Usage: node scripts/create-hyperdrive.mjs <request file> [--dry-run]");
  process.exit(1);
}
const body = readFileSync(file, "utf8").replace(/^\uFEFF/, ""); // Some Windows editors add a BOM.
if (body.includes("PASTE-PASSWORD-HERE")) {
  console.error(`${file} still holds the placeholder. Put the connector password in it and save.`);
  process.exit(1);
}
try {
  JSON.parse(body);
} catch {
  // Not the parser's own message: it can quote the file, password included.
  console.error(`${file} isn't valid JSON. Check the quotes and commas around the password.`);
  process.exit(1);
}
const result = spawnSync(process.execPath, ["node_modules/cf/bin/cf", "hyperdrive", "create", "--body", body, ...flags], { stdio: "inherit" });
process.exit(result.status ?? 1);
