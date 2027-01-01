import { errorCode, log } from "./log";
import { Client } from "pg";
import { traced } from "./trace";

/**
 * The only file that talks to the Postgres driver. Only the tenant module
 * (src/tenant.ts) calls withClient(): tools run their queries through
 * forTenant(), which wraps this in a transaction with the company set.
 *
 * In the Worker the connection string is env.HYPERDRIVE.connectionString.
 * Opening a Client then reaches Hyperdrive, close to the Worker, which hands
 * the queries to one of a few connections it keeps open to Neon. So a new
 * Client per request is cheap: no new TLS handshake and login to Neon each
 * time, and many requests share a few database connections.
 *
 * Each call opens one connection, runs the work and closes it again. Nothing
 * is kept in the Worker's memory between requests (book lesson 17.4): the
 * next request may run on a different copy of the Worker anywhere in the world.
 */
export async function withClient<T>(connectionString: string, work: (client: Client) => Promise<T>): Promise<T> {
  // Neon's "Connect" dialog adds channel_binding=require. Channel binding needs
  // the server's TLS certificate, which a Worker's socket doesn't give pg, so
  // the connection just drops ("Connection terminated unexpectedly"). TLS with
  // sslmode=verify-full still protects the password and the data.
  if (connectionString.includes("channel_binding=require")) {
    throw new Error("Remove channel_binding=require from the connection string: pg can't do channel binding inside a Worker.");
  }

  const client = new Client({
    connectionString,
    // Fail fast with a clear error instead of letting a tool call hang.
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
  });

  // A Client emits "error" when an open connection drops (for example Neon
  // scaling to zero, or a network blip). With no listener, Node-style event
  // emitters throw that error, and the whole request crashes as an unhandled
  // error. With one, we log it and the query that was running fails normally.
  client.on("error", (error) => {
    log("db_connection_error", { code: errorCode(error) }, "error");
  });

  // Its own span, so a database that is waking up doesn't look like a slow query.
  await traced("db.connect", { "db.system.name": "postgresql" }, () => client.connect());
  try {
    return await work(client);
  } finally {
    // Closing can fail if the connection already dropped; the work is done, so only log it.
    await client.end().catch((error: Error) => {
      log("db_close_error", { code: errorCode(error) }, "error");
    });
  }
}
