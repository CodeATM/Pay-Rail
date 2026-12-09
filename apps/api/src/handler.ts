import { loadEnvFile } from "@payrail/config";
import { createApp } from "./app";
import { createLambdaHandler } from "./lambda";

loadEnvFile();

export const handler = createLambdaHandler(createApp({ webhookIngress: true }));
