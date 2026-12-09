import { assertSafeTestDbUrl } from "@payrail/database";
import { loadTestOnlyEnv } from "../../../scripts/load-test-env";
import { migrateTestDb } from "../../../scripts/test-db-migrate";
import { resetTestDb } from "../../../scripts/test-db-reset";

export default async function globalSetup(): Promise<void> {
  loadTestOnlyEnv();
  assertSafeTestDbUrl(process.env.DATABASE_URL ?? "");
  await migrateTestDb();
  await resetTestDb();
}
