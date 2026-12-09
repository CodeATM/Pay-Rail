# Integration test database (local Postgres)

The S-4 suite in `tests/integration/webhook-postgres.test.ts` needs a disposable
Postgres. `docker/docker-compose.test.yml` starts a plain `postgres:16-alpine`
container named `testing_db` with an empty `payrail_test` database. No Neon API
key, project id, parent branch, cloud call, or remote host is involved.

This is a numbered human runbook. Agents do not handle production or staging
credentials. Global setup loads `.env.test` and `.env.test.local`, guards
`DATABASE_URL`, then migrates and resets the disposable database before any test
deletes rows.

1. **Start Docker Desktop.**

2. **Create the two env files from their examples.** The real files are
   gitignored; the examples contain only fixed local values.

   ```powershell
   Copy-Item docker/.env.test.example docker/.env.test
   Copy-Item .env.test.example .env.test
   ```

   The root `.env.test` already contains the local URL and `ENVIRONMENT=test`.
   If `TEST_DB_HOST_PORT` is changed in `docker/.env.test`, change the port in
   the root `.env.test` URL to match.

3. **Start the database:**

   ```powershell
   npm run test:db:up
   ```

4. **Run the integration suite:**

   ```powershell
   npm run test:integration
   ```

   Global setup migrates and resets `payrail_test` before the first fixture
   insert. The provider choke point accepts only the guarded local URL, and the
   suite still checks `current_database()` before any delete.

5. **Stop and remove the container:**

   ```powershell
   npm run test:db:down
   ```

   Container data is disposable. A fresh container starts empty for the next
   run.

## CI

Use a normal Postgres service named `testing_db` with `POSTGRES_DB=payrail_test`
and a local URL such as `postgres://neon:npg@localhost:5432/payrail_test`. The
guard accepts `localhost`, `127.0.0.1`, `::1`, and `testing_db`. If CI uses a
different hostname, set `CI=true` and `TEST_DB_ALLOWED_HOST` to that exact
hostname. No workflow files are created by this repository change.

## Warning

The dev/prod connection string must never live where an agent can read it. Keep
it out of `.env.test`, `.env.test.local`, `docker/.env.test`, and every tracked
example file. Only the disposable test URL belongs in test env files.
