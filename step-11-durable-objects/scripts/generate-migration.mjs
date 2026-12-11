// Prints the SQL for Better Auth's tables, using an empty in-memory database.
// Usage: npm run auth:generate   (writes migrations/0001_auth.sql)
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { getMigrations } from "better-auth/db/migration";
import { createAuth } from "../src/auth.ts";

const auth = createAuth({
  database: new DatabaseSync(":memory:"),
  baseURL: "http://localhost:8787",
  // Only used to build the schema. It never signs anything.
  secret: "schema-generation-only-not-a-real-secret",
});
const { compileMigrations } = await getMigrations(auth.options);
writeFileSync("migrations/0001_auth.sql", `${await compileMigrations()}\n`);
console.log("Wrote migrations/0001_auth.sql");
process.exit(0);
