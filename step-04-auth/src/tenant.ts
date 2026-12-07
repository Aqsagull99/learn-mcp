import type { Identity } from "./identity";

/**
 * Where one user's notes live in Workers KV.
 *
 * Every key starts with the company and the user, both taken from the
 * verified identity, never from a tool argument:
 *
 *   org:<orgId>:user:<userId>:note:<noteId>
 *
 * A tool can only build keys inside this prefix, and a list only reads this
 * prefix, so one user's notes can't come back for anyone else.
 */
export function noteKeys(identity: Identity) {
  const prefix = `org:${identity.orgId}:user:${identity.userId}:note:`;
  return {
    prefix,
    keyFor: (noteId: string) => `${prefix}${noteId}`,
  };
}
