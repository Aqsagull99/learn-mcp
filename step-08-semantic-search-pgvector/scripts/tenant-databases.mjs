// Every tenant database in one git-ignored secrets file (.secrets.db-dev or
// .secrets.db-prod), so scripts can work on all of them:
//
//   OWNER_DATABASE_URL=...        the shared database (shared-tier companies)
//   OWNER_DATABASE_URL_ACME=...   a dedicated database, one line per enterprise company
//
// The suffix (ACME) matches the Worker's Hyperdrive binding (HYPERDRIVE_ACME)
// and the database_binding in the D1 tenants table.

import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const OWNER_KEY = /^OWNER_DATABASE_URL(?:_([A-Z0-9_]+))?$/;

/**
 * The tenant databases in a secrets file, the shared one first.
 * Each is { name, suffix, ownerUrl }: name is "shared" or the suffix.
 */
export function tenantDatabases(envFile) {
  if (!existsSync(envFile)) throw new Error(`${envFile} not found. See .dev.vars.example for the files this step uses.`);
  const values = parseEnv(readFileSync(envFile, "utf8"));
  const databases = [];
  for (const [key, value] of Object.entries(values)) {
    const match = OWNER_KEY.exec(key);
    if (!match) continue;
    if (!value || value.includes("your-endpoint")) throw new Error(`${key} in ${envFile} is empty or still the example value.`);
    const suffix = match[1] ?? null;
    databases.push({ name: suffix ?? "shared", suffix, ownerUrl: value });
  }
  if (!databases.some((d) => d.suffix === null)) throw new Error(`OWNER_DATABASE_URL (the shared database) is missing in ${envFile}.`);
  return databases.sort((a, b) => (a.suffix === null ? -1 : b.suffix === null ? 1 : a.name.localeCompare(b.name)));
}

/** Where a database is, for printing: host and database name, never the password. */
export const describe = (url) => {
  const u = new URL(url);
  return `${u.hostname}${u.pathname} as ${u.username}`;
};
