/**
 * Root SST app config.
 *
 * Ambient typings for repository typechecking are provided by
 * `infrastructure/sst-globals.d.ts` (included via `infrastructure/tsconfig.json`)
 * to avoid pulling generated `.sst/platform` component sources into tsc.
 */
const allowedStages = new Set(["dev", "staging", "production"]);

export default $config({
  app(input) {
    const stage = input?.stage ?? "dev";
    // Kept inline because SST only permits dynamic imports inside run().
    // CI stage isolation is also enforced by scripts/validate-deploy-context.mjs.
    if (stage === "prod") {
      throw new Error('Legacy stage "prod" is not allowed; use "production".');
    }
    if (!allowedStages.has(stage)) {
      throw new Error(
        `Unsupported SST stage "${stage}". Allowed stages: ${[...allowedStages].join(", ")}.`,
      );
    }
    return {
      name: "payrail",
      home: "aws",
      providers: {
        aws: { region: "eu-north-1" },
      },
    };
  },
  async run() {
    // SST disallows top-level imports in this file, so the infrastructure
    // definition is loaded lazily from the infrastructure package folder.
    const { defineInfrastructure } = await import("./infrastructure/sst.config");
    return defineInfrastructure();
  },
});
