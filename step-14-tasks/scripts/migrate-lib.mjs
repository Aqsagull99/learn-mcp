// The migration runner. It applies the numbered SQL files in db/migrations/
// in order, each one exactly once, and records each one it ran in the table
// public.schema_migrations. The CLI (migrate.mjs) and the test setup both use it.
//
// Rules it enforces (book lesson 19.6):
// - File names are NNNN_name.sql, and the number decides the order.
// - A file that has run never runs again, and it must never be edited: its
//   checksum is stored, and a changed file stops the run. Fix a mistake with
//   a new migration instead.
// - Each file runs in its own transaction, so a failing file leaves nothing
//   half done, and the files before it stay applied.

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const FILE_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;

// Any fixed number works. Every run of this runner takes the same lock, so two
// runs at once (two terminals, or a test run beside you) wait for each other.
// It is a transaction lock, so it also works through Neon's pooled connection.
const LOCK_ID = 2026_05;

/** The migration files in order, after checking their names. */
export async function listMigrations(dir) {
  const files = (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort();
  const seen = new Map();
  for (const name of files) {
    const match = FILE_NAME.exec(name);
    if (!match) throw new Error(`${name}: migration files must be named like 0001_create_customers.sql`);
    if (seen.has(match[1])) throw new Error(`${seen.get(match[1])} and ${name} share the number ${match[1]}`);
    seen.set(match[1], name);
  }
  return files;
}

const checksum = (sql) => createHash("sha256").update(sql).digest("hex");

/**
 * Applies every migration in `dir` that has not run yet on this database.
 * Returns the names of the files it applied in this run.
 */
export async function migrate({ connectionString, dir, log = console.log }) {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
  // Without a listener, a dropped connection crashes the process instead of failing the run.
  client.on("error", (error) => log(`Database connection error: ${error.message}`));
  await client.connect();

  try {
    // The runner's own record. "name" is the primary key: one row per file, never two.
    await client.query(`
      create table if not exists public.schema_migrations (
        name       text primary key,
        checksum   text not null,
        applied_at timestamptz not null default now()
      )`);

    const files = await listMigrations(dir);
    const { rows } = await client.query("select name, checksum from public.schema_migrations");
    const recorded = new Map(rows.map((row) => [row.name, row.checksum]));

    for (const name of recorded.keys()) {
      if (!files.includes(name)) log(`Warning: ${name} ran on this database but is no longer in ${dir}`);
    }

    const applied = [];
    for (const name of files) {
      const sql = await readFile(path.join(dir, name), "utf8");
      const sum = checksum(sql);

      await client.query("begin");
      try {
        await client.query("select pg_advisory_xact_lock($1)", [LOCK_ID]);
        // Checked again inside the lock, in case another run applied it meanwhile.
        const done = await client.query("select checksum from public.schema_migrations where name = $1", [name]);
        if (done.rowCount) {
          await client.query("rollback");
          if (done.rows[0].checksum !== sum) {
            throw new Error(`${name} was edited after it ran. Put the change in a new migration and restore this file.`);
          }
          continue;
        }

        await client.query(sql);
        await client.query("insert into public.schema_migrations (name, checksum) values ($1, $2)", [name, sum]);
        await client.query("commit");
        applied.push(name);
        log(`Applied ${name}`);
      } catch (error) {
        await client.query("rollback").catch(() => {});
        if (error.message.includes("was edited after it ran")) throw error;
        throw new Error(`${name} failed, and nothing from it was kept: ${error.message}`);
      }
    }

    if (applied.length === 0) log("Nothing to apply: the database is up to date.");
    return applied;
  } finally {
    await client.end().catch(() => {});
  }
}
