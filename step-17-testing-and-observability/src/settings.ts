import { z } from "zod";
import { forTenant, type TenantContext, tenantKey } from "./tenant";
import { ToolInputError } from "./tool-helpers";

/**
 * Each company's own settings (book lesson 19.11). Neon is the source of truth
 * (company_settings, row-level security, migration 0008); Workers KV keeps a
 * copy under tenantKey(ctx, "settings") so most reads skip the database.
 *
 * KV is eventually consistent: an update clears the key at once where it ran,
 * but another Cloudflare location can still serve its old copy for up to about
 * 60 seconds. Settings change rarely, so that is accepted (TENANCY.md).
 */

export const settingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/, "Use a three-letter ISO currency code in capitals, such as PKR or USD."),
  fiscal_year_start_month: z.number().int().min(1).max(12),
  sales_threshold: z.number().min(0).max(9_999_999_999.99),
  updated_at: z.string(),
  updated_by: z.string(),
});
export type CompanySettings = z.infer<typeof settingsSchema>;
export type SettingsChange = Partial<Pick<CompanySettings, "currency" | "fiscal_year_start_month" | "sales_threshold">>;

/** The caller's company's settings, or nothing. $1 company. */
export const GET_SETTINGS_SQL = `
  select currency, fiscal_year_start_month::int as fiscal_year_start_month, sales_threshold::float8 as sales_threshold,
         to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as updated_at, updated_by
  from company_settings where org_id = $1`;

/** Creates or replaces the company's settings in one statement. $1 company, $2-$4 values, $5 who. */
export const UPSERT_SETTINGS_SQL = `
  insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
  values ($1, $2, $3, $4, $5)
  on conflict (org_id) do update
    set currency = excluded.currency, fiscal_year_start_month = excluded.fiscal_year_start_month,
        sales_threshold = excluded.sales_threshold, updated_by = excluded.updated_by, updated_at = now()
  returning currency, fiscal_year_start_month::int as fiscal_year_start_month, sales_threshold::float8 as sales_threshold,
            to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as updated_at, updated_by`;

// Long enough to save most reads, short enough that a missed clear heals itself.
const CACHE_SECONDS = 300;

/** Reads the settings: from KV when cached, else from Neon (then cached). Null when the company has none yet. */
export async function getSettings(ctx: TenantContext, cache: KVNamespace): Promise<{ settings: CompanySettings | null; cached: boolean }> {
  const key = tenantKey(ctx, "settings");
  const hit = settingsSchema.safeParse(await cache.get(key, "json"));
  if (hit.success) return { settings: hit.data, cached: true };

  const settings = await forTenant(
    ctx,
    async (client) => {
      const { rows } = await client.query<CompanySettings>(GET_SETTINGS_SQL, [ctx.orgId]);
      return rows[0] ? settingsSchema.parse(rows[0]) : null;
    },
    { readOnly: true },
  );
  // Only real settings are cached: "none yet" must not outlive the first update.
  if (settings) await cache.put(key, JSON.stringify(settings), { expirationTtl: CACHE_SECONDS });
  return { settings, cached: false };
}

/**
 * Changes some or all settings, in one transaction, then clears the cached
 * copy so the next read comes from Neon. The caller checks the admin role.
 */
/** The settings straight from Neon, never the cached copy: a confirmation must show the values it replaces. */
export function readSettings(ctx: TenantContext): Promise<CompanySettings | null> {
  return forTenant(
    ctx,
    async (client) => {
      const { rows } = await client.query<CompanySettings>(GET_SETTINGS_SQL, [ctx.orgId]);
      return rows[0] ? settingsSchema.parse(rows[0]) : null;
    },
    { readOnly: true },
  );
}

export async function updateSettings(ctx: TenantContext, cache: KVNamespace, change: SettingsChange): Promise<CompanySettings> {
  const settings = await forTenant(ctx, async (client) => {
    const { rows } = await client.query<CompanySettings>(GET_SETTINGS_SQL, [ctx.orgId]);
    const current = rows[0];
    const next = {
      currency: change.currency ?? current?.currency,
      fiscal_year_start_month: change.fiscal_year_start_month ?? current?.fiscal_year_start_month,
      sales_threshold: change.sales_threshold ?? current?.sales_threshold,
    };
    if (next.currency === undefined || next.fiscal_year_start_month === undefined || next.sales_threshold === undefined) {
      throw new ToolInputError(
        "Your company has no settings yet, so give all three the first time: currency, fiscal_year_start_month and sales_threshold.",
      );
    }
    const { rows: saved } = await client.query<CompanySettings>(UPSERT_SETTINGS_SQL, [
      ctx.orgId,
      next.currency,
      next.fiscal_year_start_month,
      next.sales_threshold,
      ctx.userId,
    ]);
    return settingsSchema.parse(saved[0]);
  });
  // After the commit: a cleared key never hides a change that was rolled back.
  await cache.delete(tenantKey(ctx, "settings"));
  return settings;
}
