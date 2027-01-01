-- Which isolation tier each company is on (TENANCY.md, section 3). Routing data
-- only, never business rows: it sits in D1 next to "organization" and "member",
-- so one query per request reads membership, role and tier together.
--
-- No row means the shared tier: a new company needs nothing here. An enterprise
-- company names the Hyperdrive binding of its own database (for example
-- HYPERDRIVE_ACME); the tenant router (step 7, instruction 4) checks that name
-- against the bindings the Worker really has.
create table "tenants" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null check ("tier" in ('shared', 'enterprise')),
  "database_binding" text,
  -- A shared company has no binding of its own; an enterprise company must have one.
  check (("tier" = 'shared' and "database_binding" is null) or ("tier" = 'enterprise' and "database_binding" is not null))
);
