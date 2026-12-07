// Types for migrate-lib.mjs, so the TypeScript test setup can call the same runner.
export function listMigrations(dir: string): Promise<string[]>;
export function migrate(options: { connectionString: string; dir: string; log?: (line: string) => void }): Promise<string[]>;
