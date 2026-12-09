import { config } from "dotenv";
import { fileURLToPath } from "node:url";

/**
 * Loads the repository-root .env file. Safe to call in Lambda: the file simply
 * does not exist there, and environment variables injected by SST win anyway.
 */
export function loadEnvFile(): void {
  config({
    path: fileURLToPath(new URL("../../../.env", import.meta.url)),
    quiet: true,
  });
}
