# Agent rules

These rules apply to every AI agent, automation, and coding tool working in this repository.

## Database migrations

Migration history is append-only and production-family databases remain
human-owned. Agents may generate a new migration and apply it only to a
disposable test database, under the limits below. If any limit cannot be met,
stop and hand that part back to a human.

### Agents must not

1. Edit, rename, delete, replace, or reorder any existing file under
   `packages/database/src/migrations/`, including `*.sql`, `meta/*.json`, and
   `meta/_journal.json`. Do not hand-edit generated metadata or journal entries.
2. Regenerate, rewrite, squash, or delete-and-regenerate existing migrations to
   change history.
3. Run `npm run db:reset`, `npm run db:reset:migrations`, `drizzle-kit push`,
   `drizzle-kit drop`, seeds, direct SQL/DDL, or any schema change outside the
   approved scripts below.
4. Point any migration command at a dev, staging or production database. Do not
   take the target from `.env`, `DATABASE_URL_DIRECT`, SST secrets, CI values or
   any live infrastructure.
5. Work around these rules with a different CLI, a shell/script, or changes in
   live infrastructure.

### Allowed when a schema change is requested

- Edit the Drizzle schema source under `packages/database/src/schema/`.
- Update application code, tests, and documentation affected by the schema.
- Run read-only validation: `npm run db:check`.
- Generate new migration files **only** with `npm run db:generate` (or
  `npm run db:generate --workspace=@payrail/database`). Let the script update
  `meta/*.json` and `meta/_journal.json`; review the generated SQL, but do not
  hand-edit existing artifacts.
- Apply generated migrations **only** with `npm run db:migrate`, and only after
  confirming all of the following:
  - `DATABASE_URL` is set explicitly in the agent process for this command;
  - the host is exactly `localhost`, `127.0.0.1`, `::1`, or `testing_db`;
  - the database name ends in `_test`;
  - the target is a disposable test database, never dev, staging or production;
  - no URL, host, user, password or secret is printed or reused.
- There is no override flag for the test-only restriction.
- Report which migration was generated and that it was applied only to the
  disposable test database (host and `_test` suffix only, never the full URL),
  and confirm no other environment was touched.

A human still owns migrations for dev, staging, production and any parent branch
that is not a disposable `_test` database.

### Allowed verification

Agents may run non-mutating checks, including:

- `npm test`
- `npm run typecheck`
- `npm run lint`
- `npm run db:check`
- `npm run validate:config`
- `npm run build`

`npm run db:migrate` is an allowed test-only schema mutation, not a verification
command. It must not be substituted for any check above.
