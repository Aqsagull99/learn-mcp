import { Client } from "pg";

/**
 * The only file that talks to the Postgres driver. Tools call withClient()
 * and never import "pg" themselves.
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
    console.error(JSON.stringify({ event: "db_connection_error", message: error.message }));
  });

  await client.connect();
  try {
    return await work(client);
  } finally {
    // Closing can fail if the connection already dropped; the work is done, so only log it.
    await client.end().catch((error: Error) => {
      console.error(JSON.stringify({ event: "db_close_error", message: error.message }));
    });
  }
}

/**
 * Runs work inside one transaction: BEGIN, the work, COMMIT. If anything in
 * the work throws, ROLLBACK undoes every statement it ran, so a write is all
 * or nothing (an order is never saved without its lines). Through Hyperdrive
 * the whole transaction runs on one pooled connection.
 */
export async function withTransaction<T>(connectionString: string, work: (client: Client) => Promise<T>): Promise<T> {
  return withClient(connectionString, async (client) => {
    await client.query("begin");
    try {
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (error) {
      // If the connection itself broke, Postgres rolls back on its own; only log a failed ROLLBACK.
      await client.query("rollback").catch((rollbackError: Error) => {
        console.error(JSON.stringify({ event: "db_rollback_error", message: rollbackError.message }));
      });
      throw error;
    }
  });
}
