/**
 * Single source of truth for PayRail deployment stages.
 *
 * SST already scopes every resource to the active stage. This module only
 * controls the closed stage allow-list, GitHub environment mapping, runtime
 * defaults and cost-conscious infrastructure limits; it does not rename any
 * infrastructure resources.
 */
export type StageName = "dev" | "staging" | "production";

export type GitHubEnvironment = "development" | "staging" | "production";

export type LogRetention =
  | "1 day"
  | "3 days"
  | "5 days"
  | "1 week"
  | "2 weeks"
  | "1 month"
  | "2 months"
  | "3 months";

export interface StageConfig {
  name: StageName;
  environment: GitHubEnvironment;
  branch: "dev" | "staging" | "main";
  nodeEnv: "development" | "production";
  logLevel: "info" | "warn";
  lambdaMemory: "512 MB" | "768 MB";
  lambdaTimeout: "20 seconds";
  apiThrottleRate: number;
  apiThrottleBurst: number;
  /** Webhook-only API Gateway limits, conservative because callbacks retry in bursts. */
  webhookThrottleRate: number;
  webhookThrottleBurst: number;
  /** Undefined leaves the function in the unreserved pool (avoids account-limit issues). */
  reservedConcurrency: number | undefined;
  logRetention: LogRetention;
  monitoringEnabled: boolean;
  tags: Record<string, string>;
}

function payrailTags(environment: GitHubEnvironment): Record<string, string> {
  return {
    Project: "PayRail",
    Environment: environment,
    ManagedBy: "SST",
    Owner: "PayRail",
  };
}

const stages: Record<StageName, StageConfig> = {
  dev: {
    name: "dev",
    environment: "development",
    branch: "dev",
    nodeEnv: "development",
    logLevel: "info",
    lambdaMemory: "512 MB",
    lambdaTimeout: "20 seconds",
    apiThrottleRate: 25,
    apiThrottleBurst: 50,
    webhookThrottleRate: 5,
    webhookThrottleBurst: 10,
    // Dev uses the unreserved pool so sst dev works on accounts with low
    // Lambda concurrency limits (AWS requires >=10 unreserved concurrency).
    reservedConcurrency: undefined,
    logRetention: "1 week",
    monitoringEnabled: false,
    tags: payrailTags("development"),
  },
  staging: {
    name: "staging",
    environment: "staging",
    branch: "staging",
    nodeEnv: "production",
    logLevel: "info",
    lambdaMemory: "512 MB",
    lambdaTimeout: "20 seconds",
    apiThrottleRate: 100,
    apiThrottleBurst: 200,
    webhookThrottleRate: 20,
    webhookThrottleBurst: 40,
    reservedConcurrency: 100,
    logRetention: "2 weeks",
    monitoringEnabled: true,
    tags: payrailTags("staging"),
  },
  production: {
    name: "production",
    environment: "production",
    branch: "main",
    nodeEnv: "production",
    logLevel: "warn",
    lambdaMemory: "768 MB",
    lambdaTimeout: "20 seconds",
    apiThrottleRate: 500,
    apiThrottleBurst: 1000,
    webhookThrottleRate: 100,
    webhookThrottleBurst: 200,
    reservedConcurrency: 200,
    logRetention: "1 month",
    monitoringEnabled: true,
    tags: payrailTags("production"),
  },
};

/**
 * CI deployment isolation is enforced by scripts/validate-deploy-context.mjs,
 * and the SST CLI shim repeats the same closed allow-list. An unknown stage,
 * including the legacy `prod`, is never accepted as a local fallback.
 */
export function getStageConfig(stage: string): StageConfig {
  const config = stages[stage as StageName];
  if (!config) {
    throw new Error(
      `Unsupported SST stage "${stage}". Allowed stages: ${Object.keys(stages).join(", ")}.`,
    );
  }
  return config;
}
