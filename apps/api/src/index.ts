import { loadEnv, loadEnvFile } from "@payrail/config";
import { createApp } from "./app";

loadEnvFile();

const env = loadEnv();
const app = createApp({ env });

app.listen(env.PORT, () => {
  console.info(`Payrail API listening on http://localhost:${env.PORT}`);
  console.info(`Health: http://localhost:${env.PORT}/api/v1/health`);
  console.info(`Docs:   http://localhost:${env.PORT}/api/v1/docs`);
});
