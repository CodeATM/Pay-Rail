import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  formatLocalDeployPlan,
  LOCAL_STAGE_MAP,
  planLocalDeploy,
} from "../scripts/deploy-local.mjs";
import {
  ALLOWED_EVENTS,
  STAGE_MAP,
  validateDeployContext,
} from "../scripts/validate-deploy-context.mjs";
import {
  parseYaml,
  readText,
  validateInfrastructureFiles,
} from "../scripts/validate-config.mjs";
import {
  CI_SETUP_FLAG,
  fingerprintFor,
  formatSecretPlan,
  parseSecretSetupArgs,
  planSecretSetup,
  SECRET_MANIFEST,
  validatePooledUrl,
} from "../scripts/setup-sst-secret.mjs";
import { verifyProductionMigration } from "../scripts/verify-production-migration.mjs";

function sourceFilesUnder(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return sourceFilesUnder(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

describe("deploy context", () => {
  const baseEnv = {
    AWS_REGION: "eu-north-1",
    STAGE: "dev",
    ENVIRONMENT: "development",
    GITHUB_REF: "refs/heads/dev",
    GITHUB_REF_TYPE: "branch",
    GITHUB_REPOSITORY: "acme/payrail",
    GITHUB_REPOSITORY_OWNER_ID: "100",
    GITHUB_REPOSITORY_ID: "200",
    GITHUB_ACTOR: "alice",
    EVENT_NAME: "push",
    EXPECTED_REPOSITORY: "acme/payrail",
    EXPECTED_OWNER_ID: "100",
    EXPECTED_REPOSITORY_ID: "200",
    ALLOWED_DEPLOY_ACTORS: "alice,bob",
    EXPECTED_AWS_ACCOUNT_ID: "694463832740",
    EXPECTED_DB_NAME: "payrail_dev",
    EXPECTED_API_LAMBDA_ROLE_ARN:
      "arn:aws:iam::694463832740:role/payrail-api-execution-development",
    EXPECTED_WORKER_LAMBDA_ROLE_ARN:
      "arn:aws:iam::694463832740:role/payrail-worker-execution-development",
    DATABASE_URL: "postgresql://user:pass@pooled.neon.tech/payrail_dev?sslmode=require",
    DATABASE_URL_DIRECT: "postgresql://user:pass@direct.neon.tech/payrail_dev?sslmode=require",
  };

  function failuresFor(overrides: Record<string, string | undefined>, checkDatabase = true) {
    return validateDeployContext({ ...baseEnv, ...overrides }, { checkDatabase }).failures.join(" | ");
  }

  describe("STAGE_MAP", () => {
    it("allows only the three approved stages", () => {
      expect(Object.keys(STAGE_MAP)).toEqual(["dev", "staging", "production"]);
    });

    it("allows only push and workflow_dispatch events", () => {
      expect([...ALLOWED_EVENTS]).toEqual(["push", "workflow_dispatch"]);
    });
  });

  describe("validateDeployContext", () => {
    it("accepts valid dev, staging and production mappings", () => {
      const cases = [
        {},
        {
          STAGE: "staging",
          ENVIRONMENT: "staging",
          GITHUB_REF: "refs/heads/staging",
          EXPECTED_DB_NAME: "payrail_staging",
          EXPECTED_API_LAMBDA_ROLE_ARN:
            "arn:aws:iam::694463832740:role/payrail-api-execution-staging",
          EXPECTED_WORKER_LAMBDA_ROLE_ARN:
            "arn:aws:iam::694463832740:role/payrail-worker-execution-staging",
          DATABASE_URL: "postgresql://user:pass@pooled.neon.tech/payrail_staging?sslmode=require",
          DATABASE_URL_DIRECT:
            "postgresql://user:pass@direct.neon.tech/payrail_staging?sslmode=require",
        },
        {
          STAGE: "production",
          ENVIRONMENT: "production",
          GITHUB_REF: "refs/heads/main",
          EVENT_NAME: "workflow_dispatch",
          EXPECTED_DB_NAME: "payrail_prod",
          EXPECTED_API_LAMBDA_ROLE_ARN:
            "arn:aws:iam::694463832740:role/payrail-api-execution-production",
          EXPECTED_WORKER_LAMBDA_ROLE_ARN:
            "arn:aws:iam::694463832740:role/payrail-worker-execution-production",
          DATABASE_URL: "postgresql://user:pass@pooled.neon.tech/payrail_prod?sslmode=require",
          DATABASE_URL_DIRECT:
            "postgresql://user:pass@direct.neon.tech/payrail_prod?sslmode=require",
        },
      ];

      for (const overrides of cases) {
        expect(validateDeployContext({ ...baseEnv, ...overrides }).ok).toBe(true);
      }
    });

    it("rejects the legacy prod stage and unknown stages", () => {
      expect(failuresFor({ STAGE: "prod" })).toContain("Unsupported stage");
      expect(failuresFor({ STAGE: "atmhomepc" })).toContain("Unsupported stage");
    });

    it("rejects forbidden events", () => {
      expect(failuresFor({ EVENT_NAME: "pull_request" })).toContain("not permitted");
      expect(failuresFor({ EVENT_NAME: "pull_request_target" })).toContain("not permitted");
      expect(failuresFor({ EVENT_NAME: "schedule" })).toContain("not permitted");
    });

    it("rejects branch and environment mismatches", () => {
      expect(failuresFor({ STAGE: "production", ENVIRONMENT: "production" })).toContain(
        "may only deploy from refs/heads/main",
      );
      expect(failuresFor({ ENVIRONMENT: "production" })).toContain("requires GitHub environment");
      expect(failuresFor({ GITHUB_REF_TYPE: "tag" })).toContain("must be a branch");
    });

    it("validates repository identity and immutable IDs", () => {
      expect(failuresFor({ GITHUB_REPOSITORY: "attacker/payrail" })).toContain("does not match");
      expect(failuresFor({ GITHUB_REPOSITORY_ID: "999" })).toContain("Immutable repository ID");
      expect(failuresFor({ GITHUB_REPOSITORY_OWNER_ID: "" })).toContain("is required");
      expect(failuresFor({ EXPECTED_REPOSITORY_ID: "abc" })).toContain("digits only");
    });

    it("validates the actor allow-list", () => {
      expect(failuresFor({ GITHUB_ACTOR: "mallory" })).toContain("is not in PAYRAIL_DEPLOY_ACTORS");
      expect(failuresFor({ ALLOWED_DEPLOY_ACTORS: "" })).toContain("at least one actor");
      expect(failuresFor({ GITHUB_ACTOR: "ALICE" })).toBe("");
    });

    it("validates region, account and split Lambda execution roles", () => {
      expect(failuresFor({ AWS_REGION: "eu-central-1" })).toContain("must be eu-north-1");
      expect(failuresFor({ EXPECTED_AWS_ACCOUNT_ID: "123" })).toContain("12-digit");
      expect(failuresFor({ EXPECTED_API_LAMBDA_ROLE_ARN: "" })).toContain(
        "PAYRAIL_API_LAMBDA_ROLE_ARN",
      );
      expect(failuresFor({ EXPECTED_WORKER_LAMBDA_ROLE_ARN: "" })).toContain(
        "PAYRAIL_WORKER_LAMBDA_ROLE_ARN",
      );
      expect(
        failuresFor({
          EXPECTED_API_LAMBDA_ROLE_ARN:
            "arn:aws:iam::694463832740:role/payrail-api-execution-production",
        }),
      ).toContain("must be the payrail-api-execution-development role");
      expect(
        failuresFor({
          EXPECTED_WORKER_LAMBDA_ROLE_ARN:
            "arn:aws:iam::694463832740:role/payrail-worker-execution-production",
        }),
      ).toContain("must be the payrail-worker-execution-development role");
    });

    it("checks database secrets before OIDC only when requested", () => {
      const withoutSecrets = { ...baseEnv, DATABASE_URL: "", DATABASE_URL_DIRECT: "" };
      expect(validateDeployContext(withoutSecrets, { checkDatabase: false }).ok).toBe(true);
      expect(failuresFor({ DATABASE_URL: "", DATABASE_URL_DIRECT: "" })).toContain("is empty");
    });

    it("rejects wrong database names and disabled TLS", () => {
      expect(failuresFor({ DATABASE_URL: "postgresql://u:p@host/other?sslmode=require" })).toContain(
        'points at database "other"',
      );
      expect(
        failuresFor({ DATABASE_URL_DIRECT: "postgresql://u:p@host/payrail_dev?sslmode=disable" }),
      ).toContain("must not disable TLS");
      expect(failuresFor({ DATABASE_URL: "mysql://u:p@host/payrail_dev" })).toContain(
        "PostgreSQL connection string",
      );
    });

    it("requires an explicit verified TLS mode on both Neon URLs", () => {
      expect(
        failuresFor({ DATABASE_URL: "postgresql://u:p@host/payrail_dev" }),
      ).toContain("must specify sslmode");
      expect(
        failuresFor({ DATABASE_URL_DIRECT: "postgresql://u:p@host/payrail_dev?sslmode=no-verify" }),
      ).toContain("verified TLS mode");
      expect(
        failuresFor({ DATABASE_URL: "postgresql://u:p@host/payrail_dev?sslmode=verify-full" }),
      ).toBe("");
    });
  });
});

describe("GitHub Actions", () => {
  const ci = parseYaml(".github/workflows/ci.yml");
  const deploy = parseYaml(".github/workflows/deploy.yml");
  const migration = parseYaml(".github/workflows/migrate-prod.yml");
  const callers = {
    dev: parseYaml(".github/workflows/deploy-dev.yml"),
    staging: parseYaml(".github/workflows/deploy-staging.yml"),
    production: parseYaml(".github/workflows/deploy-prod.yml"),
  };

  it("keeps pull request CI verification-only", () => {
    expect(ci.on.pull_request).toBeDefined();
    expect(JSON.stringify(ci)).not.toContain("id-token");
    expect(JSON.stringify(ci)).not.toContain("aws-actions/configure-aws-credentials");
    expect(JSON.stringify(ci)).not.toContain("sst deploy");
    expect(JSON.stringify(ci)).not.toContain("db:migrate");
  });

  it("gates deployment on verification and the selected environment", () => {
    expect(deploy.jobs.deploy.needs).toBe("verify");
    expect(deploy.jobs.deploy.environment).toBe("${{ inputs.environment }}");
    expect(deploy.jobs.deploy.permissions["id-token"]).toBe("write");
  });

  it("runs both guards before OIDC credentials are issued", () => {
    const names = deploy.jobs.deploy.steps.map((step: { name?: string }) => step.name);
    const context = names.indexOf("Validate deployment context");
    const database = names.indexOf("Validate database target");
    const oidc = names.indexOf("Configure AWS credentials via GitHub OIDC");
    expect(context).toBeGreaterThanOrEqual(0);
    expect(database).toBeGreaterThan(context);
    expect(oidc).toBeGreaterThan(database);

    const guard = deploy.jobs.deploy.steps[context];
    expect(guard.env.DATABASE_URL).toBeUndefined();
    expect(guard.env.GITHUB_REPOSITORY_ID).toBe("${{ github.repository_id }}");
    expect(guard.env.GITHUB_REPOSITORY_OWNER_ID).toBe("${{ github.repository_owner_id }}");
  });

  it("passes secrets only to the steps that need them", () => {
    const steps = deploy.jobs.deploy.steps;
    const databaseGuard = steps.find(
      (step: { name?: string }) => step.name === "Validate database target",
    );
    const migrationStep = steps.find(
      (step: { name?: string }) => step.name === "Apply database migrations",
    );
    expect(databaseGuard.env.DATABASE_URL).toBe("${{ secrets.database_url }}");
    expect(databaseGuard.env.DATABASE_URL_DIRECT).toBe("${{ secrets.database_url_direct }}");
    expect(migrationStep.env.DATABASE_URL).toBe("${{ secrets.database_url_direct }}");
    expect(JSON.stringify(deploy.jobs.deploy.env ?? {})).not.toContain("secrets.");
  });

  it("fails closed if seeding is requested", () => {
    const step = deploy.jobs.deploy.steps.find((item: { name?: string }) =>
      item.name?.includes("Seed database"),
    );
    expect(step.run).toContain("exit 1");
  });

  it("restricts manual dispatch to each stage's mapped branch", () => {
    const expected = [
      ["dev", "dev", "development", "refs/heads/dev"],
      ["staging", "staging", "staging", "refs/heads/staging"],
      ["production", "production", "production", "refs/heads/main"],
    ] as const;

    for (const [key, stage, environment, ref] of expected) {
      const job = callers[key].jobs.deploy;
      expect(job.with.stage).toBe(stage);
      expect(job.with.environment).toBe(environment);
      expect(job.with.aws_region).toBe("eu-north-1");
      expect(job.if).toContain("workflow_dispatch");
      expect(job.if).toContain(ref);
      expect(job.if).toContain("github.ref_type == 'branch'");
      expect(job.environment).toBeUndefined();
    }
  });

  it("requires the production environment for production deploys", () => {
    const text = readText(".github/workflows/deploy-prod.yml");
    expect(text).toContain("stage: production");
    expect(text).toContain("environment: production");
    expect(text).toContain("refs/heads/main");
  });

  it("pins every external action to a verified commit SHA", () => {
    for (const workflow of ["ci.yml", "deploy.yml", "migrate-prod.yml"]) {
      const text = readText(`.github/workflows/${workflow}`);
      const uses = [...text.matchAll(/uses:\s*([^\s#]+)/g)].map((match) => match[1]);
      for (const action of uses) {
        if (action.startsWith("./")) continue;
        expect(action).toMatch(/^[0-9a-f]{40}$/);
      }
    }
  });

  it("audits production dependencies and validates config in CI", () => {
    const names = ci.jobs.verify.steps.map((step: { name?: string }) => step.name);
    expect(names).toContain("Audit production dependencies");
    expect(names).toContain("Validate repository configuration");
    expect(readText(".npmrc")).not.toContain("audit=false");
  });

  it("never migrates production on push or pull requests", () => {
    expect(callers.production.jobs.deploy.with.run_migrations).toBe(false);
    expect(migration.on.pull_request).toBeUndefined();
    expect(migration.on.push).toBeUndefined();
    expect(migration.on.workflow_dispatch).toBeDefined();
    expect(migration.jobs.migrate.environment).toBe("production");
    expect(JSON.stringify(migration)).not.toContain("id-token");
  });

  it("requires approval, backup attestation and direct URL for production migrations", () => {
    const steps = migration.jobs.migrate.steps;
    const gate = steps.find((step: { name?: string }) => step.name?.includes("approval"));
    const databaseGuard = steps.find((step: { name?: string }) =>
      step.name?.includes("direct database"),
    );
    const migrate = steps.find(
      (step: { name?: string }) => step.name === "Apply production migrations",
    );
    expect(gate.run).toContain("verify-production-migration.mjs");
    expect(gate.env.CONFIRM_MIGRATION).toBe("${{ inputs.confirm_migration }}");
    expect(gate.env.BACKUP_VERIFIED).toBe("${{ inputs.backup_verified }}");
    expect(gate.env.BACKUP_SNAPSHOT_ID).toBe("${{ inputs.backup_snapshot_id }}");
    expect(databaseGuard.env.DATABASE_URL_DIRECT).toBe("${{ secrets.DATABASE_URL_DIRECT }}");
    expect(migrate.env.DATABASE_URL).toBe("${{ secrets.DATABASE_URL_DIRECT }}");
  });

  it("passes CORS, alarm destinations and email sender config to the SST deployment", () => {
    const deployStep = deploy.jobs.deploy.steps.find(
      (step: { name?: string }) => step.name === "Deploy SST stack",
    );
    expect(deployStep.env.PAYRAIL_CORS_ORIGINS).toBe("${{ vars.PAYRAIL_CORS_ORIGINS }}");
    expect(deployStep.env.PAYRAIL_ALARM_SNS_TOPIC_ARN).toBe(
      "${{ vars.PAYRAIL_ALARM_SNS_TOPIC_ARN }}",
    );
    expect(deployStep.env.EMAIL_FROM).toBe("${{ vars.EMAIL_FROM }}");
    expect(deployStep.env.APP_BASE_URL).toBe("${{ vars.APP_BASE_URL }}");
  });
});

describe("CloudFormation control plane", () => {
  const roleTemplate = parseYaml("infrastructure/github-oidc.yaml");
  const providerTemplate = parseYaml("infrastructure/github-oidc-provider.yaml");

  function trustCondition() {
    const role = roleTemplate.Resources.GitHubDeployRole;
    return role.Properties.AssumeRolePolicyDocument.Statement[0].Condition.StringEquals;
  }

  function deployStatements() {
    return roleTemplate.Resources.GitHubDeployRole.Properties.Policies[0].PolicyDocument.Statement;
  }

  it("passes all static infrastructure invariants", () => {
    const result = validateInfrastructureFiles();
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("keeps the OIDC provider in a retained account-level stack", () => {
    expect(providerTemplate.Resources.GitHubOIDCProvider.Type).toBe("AWS::IAM::OIDCProvider");
    expect(providerTemplate.Resources.GitHubOIDCProvider.DeletionPolicy).toBe("Retain");
    expect(providerTemplate.Resources.GitHubOIDCProvider.Properties.ThumbprintList).toBeUndefined();
    expect(roleTemplate.Resources.GitHubOIDCProvider).toBeUndefined();
  });

  it("uses immutable GitHub subject claims", () => {
    const condition = trustCondition();
    expect(condition["token.actions.githubusercontent.com:sub"]).toEqual({
      "Fn::Sub":
        "repo:${GitHubOrg}@${GitHubOwnerId}/${GitHubRepo}@${GitHubRepoId}:environment:${GitHubEnvironment}",
    });
    expect(condition["token.actions.githubusercontent.com:repository_owner_id"]).toEqual({
      Ref: "GitHubOwnerId",
    });
    expect(condition["token.actions.githubusercontent.com:repository_id"]).toEqual({
      Ref: "GitHubRepoId",
    });
    expect(JSON.stringify(condition)).not.toContain(
      "repo:${GitHubOrg}/${GitHubRepo}:environment",
    );
  });

  it("pins audience, environment, branch, event and deploy workflow", () => {
    const condition = trustCondition();
    expect(condition["token.actions.githubusercontent.com:aud"]).toBe("sts.amazonaws.com");
    expect(condition["token.actions.githubusercontent.com:environment"]).toEqual({
      Ref: "GitHubEnvironment",
    });
    expect(condition["token.actions.githubusercontent.com:ref"]).toEqual({
      "Fn::Sub": "refs/heads/${GitHubBranch}",
    });
    expect(condition["token.actions.githubusercontent.com:ref_type"]).toBe("branch");
    expect(condition["token.actions.githubusercontent.com:event_name"]).toEqual([
      "push",
      "workflow_dispatch",
    ]);
    expect(
      JSON.stringify(condition["token.actions.githubusercontent.com:job_workflow_ref"]),
    ).toContain(".github/workflows/deploy.yml@refs/heads/${GitHubBranch}");
  });

  it("enforces only the approved stage/environment/branch combinations", () => {
    const rule = JSON.stringify(roleTemplate.Rules.ValidStageMapping.Assertions);
    expect(rule).toContain("development");
    expect(rule).toContain("staging");
    expect(rule).toContain("production");
    expect(rule).toContain("main");
    expect(roleTemplate.Parameters.SSTStage.AllowedValues).toEqual([
      "dev",
      "staging",
      "production",
    ]);
  });

  it("scopes SSM parameters to bootstrap and the active stage passphrase", () => {
    const templateText = readText("infrastructure/github-oidc.yaml");
    expect(templateText).not.toContain("parameter/sst/*");
    expect(templateText).toContain("parameter/sst/passphrase/payrail/${SSTStage}");
    expect(templateText).toContain("parameter/sst/bootstrap");

    const statement = deployStatements().find((item) => item.Sid === "SSTStagePassphrase");
    expect(JSON.stringify(statement.Resource)).toContain(
      "parameter/sst/passphrase/payrail/${SSTStage}",
    );
  });

  it("limits iam:PassRole to the two retained stage execution roles", () => {
    const statements = deployStatements().filter((item) => item.Action === "iam:PassRole");
    expect(statements).toHaveLength(2);
    const resources = JSON.stringify(statements.map((item) => item.Resource));
    expect(resources).toContain("PayrailApiExecutionRole.Arn");
    expect(resources).toContain("PayrailWorkerExecutionRole.Arn");
    expect(resources).not.toContain("PayrailLambdaExecutionRole");
    for (const statement of statements) {
      expect(statement.Condition.StringEquals["iam:PassedToService"]).toBe("lambda.amazonaws.com");
    }
    expect(roleTemplate.Resources.PayrailApiExecutionRole.DeletionPolicy).toBe("Retain");
    expect(roleTemplate.Resources.PayrailWorkerExecutionRole.DeletionPolicy).toBe("Retain");
  });

  it("removes wildcard service actions and broad pass-role grants", () => {
    const actions = deployStatements().flatMap((statement) =>
      Array.isArray(statement.Action) ? statement.Action : [statement.Action],
    );
    expect(actions.filter((action) => action === "*" || action?.endsWith(":*"))).toEqual([]);
    expect(JSON.stringify(roleTemplate)).not.toContain('"iam:PassRole:*"');
  });

  it("scopes the stage email queue producer and consumer access by role", () => {
    type Policy = {
      PolicyName: string;
      PolicyDocument: { Statement: Array<{ Effect: string; Action: string[]; Resource: unknown }> };
    };
    const apiPolicies = roleTemplate.Resources.PayrailApiExecutionRole.Properties
      .Policies as Policy[];
    const workerPolicies = roleTemplate.Resources.PayrailWorkerExecutionRole.Properties
      .Policies as Policy[];
    const producer = apiPolicies.find((item) => item.PolicyName === "PayrailApiQueueProducer");
    const consumer = workerPolicies.find((item) => item.PolicyName === "PayrailWorkerQueueConsumer");
    expect(producer).toBeDefined();
    expect(consumer).toBeDefined();
    expect(producer?.PolicyDocument.Statement[0]?.Action).toContain("sqs:SendMessage");
    expect(consumer?.PolicyDocument.Statement[0]?.Action).toContain("sqs:ReceiveMessage");
    expect(consumer?.PolicyDocument.Statement[0]?.Action).toContain("sqs:DeleteMessage");
    expect(JSON.stringify(producer?.PolicyDocument.Statement[0]?.Resource)).toContain(
      "EmailProcessingQueue-${SSTStage}",
    );
    expect(JSON.stringify(consumer?.PolicyDocument.Statement[0]?.Resource)).toContain(
      "EmailProcessingQueue-${SSTStage}",
    );
    expect(JSON.stringify(producer?.PolicyDocument.Statement[0]?.Resource)).not.toContain(
      "ProviderValidationQueue",
    );
    expect(JSON.stringify(consumer?.PolicyDocument.Statement[0]?.Resource)).not.toContain(
      "ProviderValidationQueue",
    );
    expect(JSON.stringify(apiPolicies)).not.toContain("kms:");
    expect(JSON.stringify(workerPolicies)).not.toContain("kms:");
  });

  it("leaves the provider KMS key to SST instead of the role stack", () => {
    expect(roleTemplate.Resources.ProviderCredentialsKey).toBeUndefined();
    expect(roleTemplate.Resources.ProviderCredentialsAlias).toBeUndefined();
    expect(roleTemplate.Outputs.ProviderCredentialsAliasName).toBeUndefined();
    expect(roleTemplate.Outputs.ProviderCredentialsKeyArn).toBeUndefined();
  });
});

describe("SST configuration guard rails", () => {
  const rootConfig = readText("sst.config.ts");
  const appConfig = readText("infrastructure/sst.config.ts");
  const stagesConfig = readText("infrastructure/stages.ts");

  it("allows only dev, staging and production", () => {
    expect(rootConfig).toContain('new Set(["dev", "staging", "production"])');
    expect(stagesConfig).toContain('StageName = "dev" | "staging" | "production"');
    expect(stagesConfig).toContain("Unsupported SST stage");
  });

  it("rejects the legacy prod stage", () => {
    expect(rootConfig).toContain('Legacy stage "prod" is not allowed');
  });

  it("does not supply an empty database secret fallback", () => {
    expect(appConfig).toContain('new sst.Secret("DatabaseUrl")');
    expect(appConfig).not.toContain('new sst.Secret("DatabaseUrl", "")');
  });

  it("does not rely on SST protect or removal settings", () => {
    expect(rootConfig).not.toContain("protect:");
    expect(rootConfig).not.toContain("removal:");
    expect(stagesConfig).not.toContain("protect:");
    expect(stagesConfig).not.toContain("removal:");
  });

  it("requires both split Lambda roles before SST can pass them", () => {
    expect(appConfig).toContain("PAYRAIL_API_LAMBDA_ROLE_ARN");
    expect(appConfig).toContain("PAYRAIL_WORKER_LAMBDA_ROLE_ARN");
    expect(appConfig).toContain("payrail-api-execution-${stage.environment}");
    expect(appConfig).toContain("payrail-worker-execution-${stage.environment}");
    expect(appConfig).toContain("role: apiRoleArn");
    expect(appConfig).toContain("role: workerRoleArn");
    expect(appConfig).not.toContain("PAYRAIL_LAMBDA_ROLE_ARN");
  });

  it("creates the stage KMS key and alias in SST with API-only access", () => {
    expect(appConfig).toContain('new aws.kms.Key("ProviderCredentialsKey"');
    expect(appConfig).toContain('new aws.kms.Alias("ProviderCredentialsAlias"');
    expect(appConfig).toContain("enableKeyRotation: true");
    expect(appConfig).toContain("alias/payrail-provider-credentials-${stage.name}");
    expect(appConfig).toContain('Principal: { AWS: apiRoleArn }');
    for (const contextKey of ["businessId", "connectionId", "provider"]) {
      expect(appConfig).toContain(contextKey);
    }
    expect(appConfig).toContain('"ForAllValues:StringEquals"');
    expect(appConfig).toContain("AllowApiGenerateDataKeyOnly");
    expect(appConfig).toContain("AllowApiCredentialDecryptionOnly");
    const kmsBlockStart = appConfig.indexOf("const providerCredentialsKey");
    const kmsBlockEnd = appConfig.indexOf("const providerCredentialsAlias =");
    expect(appConfig.slice(kmsBlockStart, kmsBlockEnd)).not.toContain("workerRoleArn");
  });

  it("uses one producer-direct email queue and a single notification worker", () => {
    expect(appConfig).toContain('new sst.aws.Queue("EmailProcessingQueue"');
    expect(appConfig).toContain("queueName: `EmailProcessingQueue-${stage.name}`");
    expect(appConfig).toContain("visibilityTimeout: \"30 seconds\"");
    expect(appConfig).toContain("receiveWaitTimeSeconds: 20");
    expect(appConfig).toContain("apps/workers/src/lambda/process-email.lambda.handler");
    expect(appConfig).not.toContain("PayrailEmailDispatcherCron");
    expect(appConfig).not.toContain("PayrailEmailDlq");
  });

  it("validates provider credentials synchronously without a queue or worker", () => {
    expect(appConfig).not.toContain("ProviderValidationQueue");
    expect(appConfig).not.toContain("process-provider-validation.lambda");
    expect(appConfig).not.toContain("PROVIDER_VALIDATION_QUEUE_URL");
    const routeStart = appConfig.indexOf("const apiHandler = {");
    const routeBlock = appConfig.slice(routeStart);
    expect(routeBlock).toContain("PROVIDER_CREDENTIALS_KMS_KEY_ID: providerCredentialsAlias.name");
    expect(routeBlock).not.toContain("RESEND_API_KEY");
    expect(appConfig.match(/new sst\.aws\.Queue\(/g)).toHaveLength(1);
  });

  it("allows credentialed CORS with CSRF and DELETE for connection management", () => {
    expect(appConfig).toContain("allowCredentials: true");
    expect(appConfig).toContain('"X-CSRF-Token"');
    expect(appConfig).toContain('"DELETE"');
  });

  it("gives the API queue access without provider credentials", () => {
    const routeStart = appConfig.indexOf("const apiHandler = {");
    const routeBlock = appConfig.slice(routeStart);
    expect(routeBlock).toContain("EMAIL_QUEUE_URL: emailQueue.url");
    expect(routeBlock).toContain("sqs:SendMessage");
    expect(routeBlock).not.toContain("RESEND_API_KEY");
    expect(routeBlock).not.toContain("RESEND_KEY");
  });

  it("keeps the notification worker free of database credentials and packages", () => {
    const workerStart = appConfig.indexOf("const emailWorker = emailQueue.subscribe(");
    const workerBlock = appConfig.slice(
      workerStart,
      appConfig.indexOf("// A single Express handler owns routing", workerStart),
    );
    expect(workerBlock).toContain("RESEND_API_KEY: resendApiKey.value");
    expect(workerBlock).toContain("STAGE_NAME: stage.name");
    expect(workerBlock).toContain("EMAIL_FROM:");
    expect(workerBlock).toContain("APP_BASE_URL:");
    expect(workerBlock).not.toContain("DATABASE_URL");
    expect(workerBlock).not.toContain("install:");
  });

  it("keeps all email runtime code in one contracts package", () => {
    const contracts = readText("packages/email-contracts/package.json");
    const workers = readText("apps/workers/package.json");
    expect(contracts).toContain('"resend"');
    expect(contracts).toContain('"@aws-sdk/client-sqs"');
    expect(contracts).toContain('"@react-email/render"');
    expect(workers).not.toContain('"resend"');
    expect(workers).not.toContain('"@react-email/render"');
    expect(workers).not.toContain('"@aws-sdk/client-kms"');
    expect(workers).not.toContain('"@payrail/provider-credentials"');
    expect(workers).not.toContain('"@payrail/providers"');
  });

  it("scopes credential crypto imports to dedicated API factories", () => {
    const apiSources = sourceFilesUnder("apps/api/src")
      .map(readText)
      .join("\n");
    const workerSources = sourceFilesUnder("apps/workers/src")
      .map(readText)
      .join("\n");

    expect(apiSources).toContain("@payrail/provider-credentials/encrypt");
    expect(apiSources).toContain("@payrail/provider-credentials/decrypt");
    expect(workerSources).not.toContain("@payrail/provider-credentials");
    expect(workerSources).not.toContain("@payrail/providers");
  });

  it("pins the runtime, region and package installation", () => {
    expect(appConfig).toContain('runtime: "nodejs22.x"');
    expect(appConfig).toContain('install: ["pg", "argon2"]');
    expect(rootConfig).toContain("eu-north-1");
  });

  it("sets explicit CORS, throttling, optional reserved concurrency and log retention", () => {
    expect(appConfig).toContain("cors:");
    expect(appConfig).not.toContain('allowOrigins: ["*"]');
    expect(appConfig).toContain("throttlingRateLimit: stage.apiThrottleRate");
    expect(appConfig).toContain("throttlingBurstLimit: stage.apiThrottleBurst");
    expect(appConfig).toContain("webhookRouteKey");
    expect(appConfig).toContain("routeSettings:");
    expect(appConfig).toContain("throttlingRateLimit: stage.webhookThrottleRate");
    expect(appConfig).toContain("throttlingBurstLimit: stage.webhookThrottleBurst");
    expect(appConfig).toContain("api.route(webhookRouteKey, route.nodes.function.arn)");
    expect(stagesConfig).toContain("webhookThrottleRate: 5");
    expect(stagesConfig).toContain("webhookThrottleRate: 20");
    expect(stagesConfig).toContain("webhookThrottleRate: 100");
    expect(appConfig).toContain("memory: stage.lambdaMemory");
    expect(appConfig).toContain("stage.reservedConcurrency");
    expect(appConfig).toContain("concurrency: { reserved: stage.reservedConcurrency }");
    expect(appConfig).toContain("logging: { retention: stage.logRetention }");
    expect(appConfig).toContain("accessLog: { retention: stage.logRetention }");
    expect(stagesConfig).not.toContain("reservedConcurrency: 50");
    expect(stagesConfig).toContain("reservedConcurrency: 100");
    expect(stagesConfig).toContain("reservedConcurrency: 200");
  });

  it("creates stage-gated CloudWatch alarms with PayRail tags", () => {
    expect(appConfig).toContain("monitoringEnabled");
    expect(appConfig).toContain("new aws.cloudwatch.MetricAlarm");
    expect(appConfig).toContain("AWS/Lambda");
    expect(appConfig).toContain("AWS/ApiGateway");
    expect(appConfig).toContain("tags: input.tags");
    expect(appConfig).toContain("new aws.cloudwatch.MetricFilter");
    expect(appConfig).toContain('filterPattern: \'{ $.event = "webhook.rejected" }\'');
    expect(appConfig).toContain('metricName: "WebhookRejected"');
    expect(appConfig).toContain('suffix: "webhook-rejected"');
    expect(appConfig).toContain("logGroupName: route.nodes.function.name.apply");
    expect(stagesConfig).toContain('monitoringEnabled: false');
    expect(stagesConfig).toContain('monitoringEnabled: true');
  });
});

describe("local deployment wrapper", () => {
  const env = {
    DATABASE_URL: "postgresql://user:pass@pooled.neon.tech/payrail_dev?sslmode=require",
    DATABASE_URL_DIRECT: "postgresql://user:pass@direct.neon.tech/payrail_dev?sslmode=require",
    CONFIRM_PRODUCTION: "DEPLOY PRODUCTION",
  };

  it("maps only the three approved stages", () => {
    expect(Object.keys(LOCAL_STAGE_MAP)).toEqual(["dev", "staging", "production"]);
  });

  it("builds a guarded plan for each stage", () => {
    for (const stage of Object.keys(LOCAL_STAGE_MAP)) {
      const plan = planLocalDeploy(stage, env);
      expect(plan.ok).toBe(true);
      expect(plan.region).toBe("eu-north-1");
      expect(plan.steps).toHaveLength(stage === "production" ? 2 : 3);
      expect(formatLocalDeployPlan(plan)).toContain(`Stage: ${stage}`);
    }
  });

  it("never auto-migrates production from the local wrapper", () => {
    const plan = planLocalDeploy("production", env);
    expect(plan.steps.map((step) => step.name)).not.toContain(
      "Apply database migrations with the direct URL",
    );
  });

  it("rejects unknown and legacy stages", () => {
    expect(planLocalDeploy("prod", env).ok).toBe(false);
    expect(planLocalDeploy("atmhomepc", env).failures.join(" ")).toContain("Unsupported stage");
    expect(planLocalDeploy(undefined, env).ok).toBe(false);
  });

  it("requires explicit production confirmation", () => {
    const plan = planLocalDeploy("production", { ...env, CONFIRM_PRODUCTION: "" });
    expect(plan.ok).toBe(false);
    expect(plan.failures.join(" ")).toContain('CONFIRM_PRODUCTION="DEPLOY PRODUCTION"');
  });

  it("requires both database URLs for real deployments", () => {
    const plan = planLocalDeploy("dev", { DATABASE_URL: "", DATABASE_URL_DIRECT: "" });
    expect(plan.ok).toBe(false);
    expect(plan.failures.join(" ")).toContain("DATABASE_URL is required");
    expect(plan.failures.join(" ")).toContain("DATABASE_URL_DIRECT is required");
  });

  it("allows preview without secrets and never prints secret values", () => {
    const plan = planLocalDeploy("dev", {}, { dryRun: true });
    expect(plan.ok).toBe(true);
    const output = formatLocalDeployPlan(plan);
    expect(output).toContain("Ensure SST secrets");
    expect(output).toContain("setup-sst-secret.mjs");
    expect(output).not.toContain(env.DATABASE_URL);
  });
});

describe("production migration gate", () => {
  const base = {
    CONFIRM_MIGRATION: "MIGRATE PRODUCTION",
    BACKUP_VERIFIED: "true",
    BACKUP_SNAPSHOT_ID: "neon-snapshot-20261119-abc123",
    STAGE: "production",
    ENVIRONMENT: "production",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_TYPE: "branch",
    EVENT_NAME: "workflow_dispatch",
  };

  function failures(overrides: Record<string, string>) {
    return verifyProductionMigration({ ...base, ...overrides }).failures.join(" | ");
  }

  it("accepts a fully attested dispatch from main", () => {
    expect(verifyProductionMigration(base).ok).toBe(true);
  });

  it("rejects missing confirmation and missing backup attestation", () => {
    expect(failures({ CONFIRM_MIGRATION: "yes" })).toContain("MIGRATE PRODUCTION");
    expect(failures({ BACKUP_VERIFIED: "false" })).toContain("BACKUP_VERIFIED");
  });

  it("rejects weak snapshot identifiers", () => {
    expect(failures({ BACKUP_SNAPSHOT_ID: "" })).toContain("BACKUP_SNAPSHOT_ID");
    expect(failures({ BACKUP_SNAPSHOT_ID: "id with spaces" })).toContain("BACKUP_SNAPSHOT_ID");
  });

  it("rejects push, pull request, tag and non-main migration paths", () => {
    expect(failures({ EVENT_NAME: "push" })).toContain("workflow_dispatch");
    expect(failures({ EVENT_NAME: "pull_request" })).toContain("workflow_dispatch");
    expect(failures({ GITHUB_REF_TYPE: "tag" })).toContain("branch");
    expect(failures({ GITHUB_REF: "refs/heads/dev" })).toContain("refs/heads/main");
  });
});

describe("SST secret setup", () => {
  const pooled = "postgresql://user:secret@pooled.neon.tech/payrail_dev?sslmode=require";
  const resend = "re_test_secret_value";
  const env = { DATABASE_URL: pooled, RESEND_API_KEY: resend };
  const hashes = new Map<string, string>([
    ["DatabaseUrl", fingerprintFor(pooled)],
    ["ResendApiKey", fingerprintFor(resend)],
  ]);
  const readFp = (_stage: string, name: string) => hashes.get(name);

  it("runs setup before sst dev", () => {
    const scripts = JSON.parse(readText("package.json")).scripts;
    expect(scripts["sst:dev"]).toContain("setup-sst-secret.mjs dev");
    expect(scripts["sst:dev"]).toContain("sst dev --stage dev");
  });

  it("registers manifest secrets (database and worker-only Resend key)", () => {
    expect(SECRET_MANIFEST.map((secret) => [secret.name, secret.envVar])).toEqual([
      ["DatabaseUrl", "DATABASE_URL"],
      ["ResendApiKey", "RESEND_API_KEY"],
    ]);
  });

  it("defaults to dev and parses flags", () => {
    expect(parseSecretSetupArgs([]).stage).toBe("dev");
    expect(parseSecretSetupArgs(["staging", "--force", "--dry-run"])).toEqual({
      stage: "staging",
      force: true,
      dryRun: true,
      ci: false,
    });
    expect(parseSecretSetupArgs(["production", "--ci"]).ci).toBe(true);
    expect(() => parseSecretSetupArgs(["dev", "staging"])).toThrow(/one stage/i);
  });

  it("validates pooled URLs but allows local Postgres without TLS", () => {
    expect(validatePooledUrl("postgresql://payrail:payrail@localhost:5432/payrail")).toEqual([]);
    expect(validatePooledUrl(pooled)).toEqual([]);
    expect(validatePooledUrl("postgresql://u:p@host/payrail_dev?sslmode=prefer")[0]).toContain(
      "sslmode=require",
    );
    expect(validatePooledUrl("mysql://u:p@host/payrail_dev")[0]).toContain("PostgreSQL");
    expect(validatePooledUrl("", "MY_URL")[0]).toContain("MY_URL is empty");
  });

  it("skips unchanged secrets and sets changed or missing ones", () => {
    const base = { stage: "dev", env, readFingerprint: readFp };
    expect(
      planSecretSetup({ ...base, existingSecretNames: new Set(["DatabaseUrl", "ResendApiKey"]) })
        .items[0].action,
    ).toBe("skip");
    hashes.set("DatabaseUrl", "old");
    expect(
      planSecretSetup({ ...base, existingSecretNames: new Set(["DatabaseUrl", "ResendApiKey"]) })
        .items[0].action,
    ).toBe("set");
    hashes.set("DatabaseUrl", fingerprintFor(pooled));
    expect(
      planSecretSetup({ ...base, existingSecretNames: new Set(["ResendApiKey"]) }).items[0].action,
    ).toBe("set");
    expect(planSecretSetup({ ...base, force: true }).items[0].action).toBe("set");
  });

  it("checks the secret when only the fingerprint is present", () => {
    const plan = planSecretSetup({ stage: "dev", env, readFingerprint: readFp });
    expect(plan.items[0].action).toBe("check");
    expect(plan.needsSecretCheck).toBe(true);
  });

  it("plans, validates and redacts every manifest secret", () => {
    const webhookValue = "whsec_super_secret";
    const secrets = [
      ...SECRET_MANIFEST,
      { name: "PaystackWebhookSecret", envVar: "PAYSTACK_WEBHOOK_SECRET", githubSecret: "paystack_webhook_secret" },
    ];
    const multiEnv = { ...env, PAYSTACK_WEBHOOK_SECRET: webhookValue };
    const plan = planSecretSetup({
      stage: "dev",
      env: multiEnv,
      secrets,
      readFingerprint: () => undefined,
    });
    expect(plan.ok).toBe(true);
    expect(plan.items.map((item) => item.name)).toEqual([
      "DatabaseUrl",
      "ResendApiKey",
      "PaystackWebhookSecret",
    ]);
    const output = formatSecretPlan(plan);
    expect(output).toContain("PaystackWebhookSecret");
    expect(output).toContain("[REDACTED]");
    expect(output).not.toContain(pooled);
    expect(output).not.toContain(resend);
    expect(output).not.toContain(webhookValue);

    const missing = planSecretSetup({ stage: "dev", env, secrets });
    expect(missing.ok).toBe(false);
    expect(missing.failures.join(" ")).toContain("PAYSTACK_WEBHOOK_SECRET is empty");
  });

  it("requires confirmation for production unless CI is explicitly authorized", () => {
    const denied = planSecretSetup({ stage: "production", env, readFingerprint: readFp });
    expect(denied.ok).toBe(false);
    expect(denied.failures.join(" ")).toContain("CONFIRM_PRODUCTION");

    const badCi = planSecretSetup({ stage: "production", env, ci: true, readFingerprint: readFp });
    expect(badCi.ok).toBe(false);
    expect(badCi.failures.join(" ")).toContain(CI_SETUP_FLAG);

    const goodCi = planSecretSetup({
      stage: "production",
      env: { ...env, GITHUB_ACTIONS: "true", [CI_SETUP_FLAG]: "true" },
      ci: true,
      readFingerprint: readFp,
    });
    expect(goodCi.ok).toBe(true);
  });
});

describe("database schema guard rails", () => {
  const migrationsDir = "packages/database/src/migrations";
  const metaDir = `${migrationsDir}/meta`;
  const migrationFiles = readdirSync(migrationsDir).filter((file) => file.endsWith(".sql"));
  const migrationText = migrationFiles
    .map((file) => readText(`${migrationsDir}/${file}`))
    .join("\n");
  const metaText = readdirSync(metaDir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => readText(`${metaDir}/${file}`))
    .join("\n");

  it("does not declare an email outbox schema", () => {
    const schemaFiles = readdirSync("packages/database/src/schema");
    expect(schemaFiles.some((file) => file.includes("email-outbox"))).toBe(false);
    expect(readText("packages/database/src/schema/index.ts")).not.toContain("email-outbox");
    const enums = readText("packages/database/src/schema/enums.ts");
    expect(enums).not.toContain("emailOutboxStatus");
    expect(enums).not.toContain("email_outbox_status");
  });

  it("does not leave email outbox artifacts in migrations", () => {
    expect(`${migrationText}\n${metaText}`).not.toMatch(/email[_\s-]?outbox/i);
  });

  it("keeps migration history present without constraining human-authored migrations", () => {
    expect(migrationFiles.length).toBeGreaterThan(0);
  });

  it("gives every externally addressable table a unique seven-character public ID", () => {
    const schemaText = readdirSync("packages/database/src/schema")
      .filter((file) => file.endsWith(".ts"))
      .map((file) => readText(`packages/database/src/schema/${file}`))
      .join("\n");
    const externalTables = [
      "businesses",
      "users",
      "api_keys",
      "provider_accounts",
      "webhook_endpoints",
      "reconciliation_runs",
      "reconciliation_issues",
      "payment_transactions",
      "webhook_events",
      "delivery_attempts",
      "provider_connections",
    ];

    expect(schemaText.match(/varchar\("public_id", \{ length: 7 \}\)/g)).toHaveLength(
      externalTables.length,
    );
    for (const table of externalTables) {
      expect(schemaText).toContain(`uniqueIndex("${table}_public_id_uq")`);
    }
    // Migrations are human-owned. The new provider_connections migration is
    // intentionally absent until a human authors and applies it.
    for (const table of externalTables.filter((name) => name !== "provider_connections")) {
      expect(migrationText).toContain(`CREATE UNIQUE INDEX "${table}_public_id_uq"`);
    }
    expect(migrationText).not.toContain("outbox_messages_public_id_uq");
  });

  it("does not serialize internal ULIDs as API entity IDs", () => {
    const controllers = [
      readText("apps/api/src/controllers/v1/auth.controller.ts"),
      readText("apps/api/src/controllers/v1/businesses.controller.ts"),
    ].join("\n");

    expect(controllers).toContain("public_id");
    expect(controllers).not.toMatch(/\bid:\s*(result\.user|req\.auth!)/);
  });
});
