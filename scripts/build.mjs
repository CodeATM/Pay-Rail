import { build } from "esbuild";

/**
 * Production bundle check. SST performs its own bundling at deploy time; this
 * script gives CI a fast, deterministic way to verify the Lambda entry point
 * can be bundled for Node 22 before any AWS credentials are involved.
 */
await build({
  entryPoints: ["apps/api/src/handler.ts"],
  outfile: ".build/handler.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: true,
  // `pg` is installed into the Lambda package by SST (`nodejs.install`).
  external: ["pg"],
  logLevel: "info",
});

console.log("Production bundle written to .build/handler.mjs");
