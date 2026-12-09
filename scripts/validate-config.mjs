/**
 * Static validation for the YAML control plane and SST guard rails. This does
 * not call AWS or GitHub; it is safe to run in CI and locally.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { SECRET_MANIFEST } from "./setup-sst-secret.mjs";

const scalarTags = [
  ["Ref", "Ref"],
  ["GetAtt", "Fn::GetAtt"],
  ["Equals", "Fn::Equals"],
  ["And", "Fn::And"],
  ["Or", "Fn::Or"],
  ["Not", "Fn::Not"],
  ["If", "Fn::If"],
  ["Condition", "Condition"],
  ["ImportValue", "Fn::ImportValue"],
  ["Base64", "Fn::Base64"],
  ["GetAZs", "Fn::GetAZs"],
  ["Cidr", "Fn::Cidr"],
  ["Transform", "Fn::Transform"],
];

const sequenceTags = [
  ["Sub", "Fn::Sub"],
  ["Join", "Fn::Join"],
  ["Select", "Fn::Select"],
  ["Split", "Fn::Split"],
  ["FindInMap", "Fn::FindInMap"],
  ["Equals", "Fn::Equals"],
  ["And", "Fn::And"],
  ["Or", "Fn::Or"],
  ["Not", "Fn::Not"],
  ["If", "Fn::If"],
  ["GetAtt", "Fn::GetAtt"],
  ["Cidr", "Fn::Cidr"],
  ["ImportValue", "Fn::ImportValue"],
  ["Base64", "Fn::Base64"],
  ["GetAZs", "Fn::GetAZs"],
  ["Condition", "Condition"],
];

const customTags = [
  ...scalarTags.map(([tag, key]) => ({
    tag: `!${tag}`,
    resolve: (value) => ({ [key]: value }),
  })),
  ...sequenceTags.map(([tag, key]) => ({
    tag: `!${tag}`,
    collection: "seq",
    resolve: (value) => ({ [key]: value }),
  })),
  {
    tag: "!Sub",
    resolve: (value) => ({ "Fn::Sub": value }),
  },
];

export function readText(path) {
  return readFileSync(resolve(process.cwd(), path), "utf8");
}

export function parseYaml(path) {
  return parse(readText(path), { customTags });
}

function assert(condition, failures, message) {
  if (!condition) failures.push(message);
}

function statementActions(statement) {
  const value = statement.Action;
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string");
  return [];
}

export function validateInfrastructureFiles(root = process.cwd()) {
  const previousCwd = process.cwd();
  const failures = [];
  process.chdir(root);

  try {
    const ci = parseYaml(".github/workflows/ci.yml");
    const deploy = parseYaml(".github/workflows/deploy.yml");
    const migration = parseYaml(".github/workflows/migrate-prod.yml");
    const dev = parseYaml(".github/workflows/deploy-dev.yml");
    const staging = parseYaml(".github/workflows/deploy-staging.yml");
    const production = parseYaml(".github/workflows/deploy-prod.yml");
    const roleTemplate = parseYaml("infrastructure/github-oidc.yaml");
    const providerTemplate = parseYaml("infrastructure/github-oidc-provider.yaml");
    const rootSst = readText("sst.config.ts");
    const appSst = readText("infrastructure/sst.config.ts");
    const stageConfig = readText("infrastructure/stages.ts");
    const localDeployScript = readText("scripts/deploy-local.mjs");
    const packageJson = JSON.parse(readText("package.json"));
    const npmrc = readText(".npmrc");
    const dependabot = parseYaml(".github/dependabot.yml");

    assert(JSON.stringify(ci).includes('"id-token"') === false, failures, "ci.yml must not request id-token.");
    assert("workflow_call" in (ci.on ?? {}), failures, "ci.yml must remain reusable.");
    assert("pull_request" in (ci.on ?? {}), failures, "ci.yml must run on pull requests.");
    assert(
      JSON.stringify(ci).includes("npm run audit"),
      failures,
      "CI must audit production dependencies.",
    );
    assert(!npmrc.includes("audit=false"), failures, "npm auditing must not be disabled.");
    assert(
      packageJson.scripts?.audit === "npm audit --omit=dev --audit-level=high",
      failures,
      "The audit script must gate high-severity production advisories.",
    );
    assert(packageJson.devDependencies?.sst === "3.19.3", failures, "SST must be pinned to 3.19.3.");
    assert(
      packageJson.scripts?.["setup:sst"] === "node scripts/setup-sst-secret.mjs",
      failures,
      "The SST secret setup script must be available.",
    );
    assert(
      String(packageJson.scripts?.["sst:dev"] ?? "").includes("setup-sst-secret.mjs dev") &&
        String(packageJson.scripts?.["sst:dev"] ?? "").includes("sst dev --stage dev"),
      failures,
      "sst:dev must set the database secret before starting SST dev.",
    );
    assert(
      localDeployScript.includes("setup-sst-secret.mjs") &&
        !localDeployScript.includes('"secret", "set"'),
      failures,
      "The deploy wrapper must use the idempotent SST secret setup script.",
    );
    assert(
      dependabot.updates?.some((update) => update["package-ecosystem"] === "npm") &&
        dependabot.updates?.some((update) => update["package-ecosystem"] === "github-actions"),
      failures,
      "Dependabot must cover npm and GitHub Actions.",
    );

    for (const workflow of ["ci.yml", "deploy.yml", "migrate-prod.yml"]) {
      const text = readText(`.github/workflows/${workflow}`);
      const actions = [...text.matchAll(/uses:\s*([^\s#]+)/g)].map((match) => match[1]);
      const unpinned = actions.filter(
        (action) => !action.startsWith("./") && !/^[0-9a-f]{40}$/.test(action),
      );
      assert(unpinned.length === 0, failures, `${workflow} has unpinned actions: ${unpinned.join(", ")}`);
    }

    const deploySteps = deploy.jobs?.deploy?.steps ?? [];
    const stepNames = deploySteps.map((step) => step.name ?? "");
    const contextGuardIndex = stepNames.findIndex((name) => name === "Validate deployment context");
    const databaseGuardIndex = stepNames.findIndex((name) => name === "Validate database target");
    const oidcIndex = stepNames.findIndex((name) => name.includes("Configure AWS credentials"));

    assert(deploy.jobs?.deploy?.needs === "verify", failures, "Deploy must depend on verification.");
    assert(
      deploy.jobs?.deploy?.environment === "${{ inputs.environment }}",
      failures,
      "Deploy must run in the selected GitHub environment.",
    );
    assert(contextGuardIndex >= 0, failures, "Missing context guard step.");
    assert(databaseGuardIndex > contextGuardIndex, failures, "Database guard must follow context guard.");
    assert(oidcIndex > databaseGuardIndex, failures, "OIDC login must follow both guards.");
    assert(
      deploySteps[contextGuardIndex]?.env?.DATABASE_URL === undefined,
      failures,
      "Context guard must not receive database secrets.",
    );
    assert(
      deploySteps[databaseGuardIndex]?.env?.DATABASE_URL === "${{ secrets.database_url }}",
      failures,
      "Database guard must receive the pooled secret explicitly.",
    );
    assert(
      String(deploySteps.find((step) => step.name?.includes("Seed database"))?.run ?? "").includes(
        "exit 1",
      ),
      failures,
      "Seeding must fail closed until a safe seed script exists.",
    );

    // The secret manifest is the single source of truth for local and CI setup.
    const secretStep = deploySteps.find((step) => step.name === "Store SST secrets");
    assert(Boolean(secretStep), failures, "Missing manifest-driven SST secret step.");
    assert(
      String(secretStep?.run ?? "").includes("setup-sst-secret.mjs") &&
        String(secretStep?.run ?? "").includes("--ci"),
      failures,
      "CI must store SST secrets through the manifest-driven setup script.",
    );
    assert(
      !JSON.stringify(deploySteps).includes("sst secret set"),
      failures,
      "CI must not hardcode SST secret writes outside the setup script.",
    );
    assert(
      secretStep?.env?.PAYRAIL_CI_SECRET_SETUP === "true",
      failures,
      "CI must explicitly authorize secret setup.",
    );

    const declaredSecrets = deploy.on?.workflow_call?.secrets ?? {};
    for (const secret of SECRET_MANIFEST) {
      assert(
        secretStep?.env?.[secret.envVar] === `\${{ secrets.${secret.githubSecret} }}`,
        failures,
        `${secret.name} must map ${secret.envVar} from secrets.${secret.githubSecret} in CI.`,
      );
      assert(
        Boolean(declaredSecrets[secret.githubSecret]),
        failures,
        `secrets.${secret.githubSecret} must be declared by deploy.yml for ${secret.name}.`,
      );
    }

    const callers = [
      [dev, "dev", "development", "refs/heads/dev"],
      [staging, "staging", "staging", "refs/heads/staging"],
      [production, "production", "production", "refs/heads/main"],
    ];
    for (const [workflow, stage, environment, ref] of callers) {
      const job = workflow.jobs?.deploy;
      assert(job?.uses === "./.github/workflows/deploy.yml", failures, `${stage} caller is wrong.`);
      assert(job?.with?.stage === stage, failures, `${stage} caller stage is wrong.`);
      assert(job?.with?.environment === environment, failures, `${stage} caller environment is wrong.`);
      assert(job?.with?.aws_region === "eu-north-1", failures, `${stage} caller region is wrong.`);
      assert(String(job?.if ?? "").includes(ref), failures, `${stage} dispatch ref is not restricted.`);
      assert(String(job?.if ?? "").includes("workflow_dispatch"), failures, `${stage} dispatch is not handled.`);
      assert(job?.environment === undefined, failures, `${stage} caller must not set environment.`);
    }

    assert(production.jobs?.deploy?.with?.run_migrations === false, failures, "Production deploys must not run migrations automatically.");
    assert("workflow_dispatch" in (migration.on ?? {}), failures, "Production migrations must be dispatch-only.");
    assert(migration.on?.push === undefined, failures, "Production migrations must not run on push.");
    assert(migration.on?.pull_request === undefined, failures, "Production migrations must not run on pull requests.");
    assert(migration.jobs?.migrate?.environment === "production", failures, "Production migrations require the production environment.");
    assert(JSON.stringify(migration).includes('"id-token"') === false, failures, "Migrations must not request AWS credentials.");
    assert(
      JSON.stringify(migration.jobs?.migrate?.steps ?? []).includes("verify-production-migration.mjs"),
      failures,
      "Production migrations require the approval and backup gate.",
    );

    assert(
      Boolean(providerTemplate.Rules?.RegionIsEuNorth1?.Assertions?.[0]?.Assert),
      failures,
      "Provider stack region rule must use the Assert property.",
    );
    assert(
      Boolean(roleTemplate.Rules?.RegionIsEuNorth1?.Assertions?.[0]?.Assert),
      failures,
      "Role stack region rule must use the Assert property.",
    );
    assert(!providerTemplate.Resources?.GitHubDeployRole, failures, "Provider stack must not create roles.");
    const provider = providerTemplate.Resources?.GitHubOIDCProvider;
    assert(provider?.Type === "AWS::IAM::OIDCProvider", failures, "Provider stack is missing the OIDC provider.");
    assert(provider?.DeletionPolicy === "Retain", failures, "OIDC provider must be retained.");
    assert(provider?.Properties?.ClientIdList?.includes("sts.amazonaws.com"), failures, "OIDC audience is wrong.");
    assert(provider?.Properties?.ThumbprintList === undefined, failures, "Do not pin GitHub OIDC thumbprints.");

    assert(!roleTemplate.Resources?.GitHubOIDCProvider, failures, "Role stack must not create the OIDC provider.");
    assert(roleTemplate.Resources?.GitHubDeployRole, failures, "Role stack is missing the deploy role.");
    assert(roleTemplate.Resources?.PayrailApiExecutionRole, failures, "Role stack is missing the API execution role.");
    assert(roleTemplate.Resources?.PayrailWorkerExecutionRole, failures, "Role stack is missing the worker execution role.");
    assert(roleTemplate.Resources?.PayrailApiExecutionRole?.DeletionPolicy === "Retain", failures, "API execution role must be retained.");
    assert(roleTemplate.Resources?.PayrailWorkerExecutionRole?.DeletionPolicy === "Retain", failures, "Worker execution role must be retained.");

    const roleJson = JSON.stringify(roleTemplate);
    assert(roleJson.includes("repo:${GitHubOrg}@${GitHubOwnerId}/${GitHubRepo}@${GitHubRepoId}"), failures, "OIDC subject must use immutable IDs.");
    assert(!roleJson.includes("repo:${GitHubOrg}/${GitHubRepo}:environment"), failures, "Legacy name-only OIDC subject remains.");
    assert(roleJson.includes("token.actions.githubusercontent.com:ref"), failures, "OIDC trust must pin the branch ref.");
    assert(roleJson.includes("token.actions.githubusercontent.com:event_name"), failures, "OIDC trust must pin trusted events.");
    assert(roleJson.includes("job_workflow_ref"), failures, "OIDC trust must pin the deploy workflow.");
    assert(!roleJson.includes("parameter/sst/*"), failures, "SSM access must not span all SST parameters.");
    assert(roleJson.includes("parameter/sst/passphrase/payrail/${SSTStage}"), failures, "Passphrase access must be stage-scoped.");
    assert(roleJson.includes("parameter/sst/bootstrap"), failures, "Bootstrap parameter access is missing.");
    const statements = roleTemplate.Resources?.GitHubDeployRole?.Properties?.Policies?.[0]?.PolicyDocument?.Statement ?? [];
    const wildcardActions = statements.flatMap(statementActions).filter((action) => action.endsWith(":*") || action === "*");
    assert(wildcardActions.length === 0, failures, `Wildcard actions remain: ${wildcardActions.join(", ")}.`);
    const broadPassRole = statements.filter((statement) => {
      const actions = statementActions(statement);
      return actions.includes("iam:PassRole") && actions.length > 1;
    });
    assert(broadPassRole.length === 0, failures, "PassRole must be isolated in its own statement.");
    const passRoleStatements = statements.filter((statement) =>
      statementActions(statement).includes("iam:PassRole"),
    );
    assert(passRoleStatements.length === 2, failures, "PassRole must cover exactly the API and worker roles.");
    const passRoleResources = JSON.stringify(passRoleStatements.map((statement) => statement.Resource));
    assert(
      passRoleResources.includes("PayrailApiExecutionRole.Arn") &&
        passRoleResources.includes("PayrailWorkerExecutionRole.Arn") &&
        !passRoleResources.includes("PayrailLambdaExecutionRole"),
      failures,
      "PassRole is not restricted to the two retained runtime roles.",
    );

    const apiRole = roleTemplate.Resources?.PayrailApiExecutionRole;
    const workerRole = roleTemplate.Resources?.PayrailWorkerExecutionRole;
    const apiPolicies = apiRole?.Properties?.Policies ?? [];
    const workerPolicies = workerRole?.Properties?.Policies ?? [];
    const apiPolicyJson = JSON.stringify(apiPolicies);
    const workerPolicyJson = JSON.stringify(workerPolicies);
    assert(apiPolicyJson.includes("EmailProcessingQueue-${SSTStage}"), failures, "API role lacks the email queue producer grant.");
    assert(workerPolicyJson.includes("EmailProcessingQueue-${SSTStage}"), failures, "Worker role lacks the email queue consumer grant.");
    assert(!apiPolicyJson.includes("kms:"), failures, "API IAM policies must not grant KMS directly; use the key policy.");
    assert(!workerPolicyJson.includes("kms:"), failures, "Worker IAM policies must not grant KMS directly; use the key policy.");

    assert(!roleTemplate.Resources?.ProviderCredentialsKey, failures, "KMS key must be created by SST, not the role stack.");
    assert(!roleTemplate.Resources?.ProviderCredentialsAlias, failures, "KMS alias must be created by SST, not the role stack.");
    assert(!roleTemplate.Outputs?.ProviderCredentialsAliasName, failures, "Role stack must not output an SST-managed KMS alias.");

    const mapping = JSON.stringify(roleTemplate.Rules?.ValidStageMapping?.Assertions ?? []);
    assert(mapping.includes("development") && mapping.includes("dev"), failures, "Dev mapping rule is missing.");
    assert(mapping.includes("staging"), failures, "Staging mapping rule is missing.");
    assert(mapping.includes("production") && mapping.includes("main"), failures, "Production mapping rule is missing.");

    assert(!appSst.includes('new sst.Secret("DatabaseUrl", "")'), failures, "Empty DatabaseUrl fallback remains.");
    assert(!rootSst.includes("removal:"), failures, "Root SST config still sets removal behavior.");
    assert(!rootSst.includes("protect:"), failures, "Root SST config still sets protect.");
    assert(!stageConfig.includes("removal:"), failures, "Stage config still sets removal behavior.");
    assert(!stageConfig.includes("protect:"), failures, "Stage config still sets protect.");
    assert(stageConfig.includes('Unsupported SST stage'), failures, "Stage config must fail closed.");
    assert(rootSst.includes('Unsupported SST stage'), failures, "SST shim must fail closed.");
    assert(appSst.includes("cors:"), failures, "API CORS must be configured explicitly.");
    assert(!appSst.includes("allowOrigins: [\"*\"]"), failures, "Wildcard CORS origins are not allowed.");
    assert(appSst.includes("allowCredentials: true"), failures, "Cookie-auth CORS must allow credentials.");
    assert(appSst.includes("\"X-CSRF-Token\""), failures, "CORS must allow the CSRF header.");
    assert(appSst.includes("\"DELETE\""), failures, "CORS must allow DELETE for connection removal.");
    assert(appSst.includes("PAYRAIL_API_LAMBDA_ROLE_ARN"), failures, "SST must require the split API role.");
    assert(appSst.includes("PAYRAIL_WORKER_LAMBDA_ROLE_ARN"), failures, "SST must require the split worker role.");
    assert(appSst.includes("payrail-api-execution-${stage.environment}"), failures, "API role name must be stage-scoped.");
    assert(appSst.includes("payrail-worker-execution-${stage.environment}"), failures, "Worker role name must be stage-scoped.");
    assert(!appSst.includes("PAYRAIL_LAMBDA_ROLE_ARN"), failures, "Shared Lambda role wiring remains.");
    assert(!appSst.includes("ProviderValidationQueue"), failures, "Provider validation queue wiring remains.");
    assert(!appSst.includes("PROVIDER_VALIDATION_QUEUE_URL"), failures, "Provider validation queue URL remains.");
    assert(!appSst.includes("process-provider-validation.lambda"), failures, "Provider validation worker wiring remains.");
    assert(appSst.includes('new aws.kms.Key("ProviderCredentialsKey"'), failures, "SST must create the provider credentials KMS key.");
    assert(appSst.includes('new aws.kms.Alias("ProviderCredentialsAlias"'), failures, "SST must create the provider credentials KMS alias.");
    assert(appSst.includes("enableKeyRotation: true"), failures, "Provider credentials KMS rotation must be enabled.");
    assert(appSst.includes("alias/payrail-provider-credentials-${stage.name}"), failures, "Provider credentials alias must be stage-scoped.");
    assert(appSst.includes("PROVIDER_CREDENTIALS_KMS_KEY_ID: providerCredentialsAlias.name"), failures, "API must use the SST-created alias.");
    const kmsBlockStart = appSst.indexOf("const providerCredentialsKey");
    const kmsBlockEnd = appSst.indexOf("const providerCredentialsAlias =");
    const kmsBlock = appSst.slice(kmsBlockStart, kmsBlockEnd);
    assert(!kmsBlock.includes("workerRoleArn"), failures, "Worker role must not appear in the KMS key policy.");
    for (const contextKey of ["businessId", "connectionId", "provider"]) {
      assert(appSst.includes(contextKey), failures, `KMS key policy is missing the ${contextKey} context key.`);
    }
    assert(appSst.includes('"ForAllValues:StringEquals"'), failures, "KMS key policy must restrict encryption context keys.");
    assert(appSst.includes("Principal: { AWS: apiRoleArn }"), failures, "KMS key policy must grant only the API role.");
    assert(appSst.includes("AllowApiGenerateDataKeyOnly"), failures, "KMS key policy must scope API GenerateDataKey.");
    assert(appSst.includes("AllowApiCredentialDecryptionOnly"), failures, "KMS key policy must scope API credential decryption.");
    assert(appSst.includes("throttlingRateLimit"), failures, "API throttling is missing.");
    assert(appSst.includes("memory: stage.lambdaMemory"), failures, "Lambda memory is not stage-controlled.");
    assert(
      appSst.includes("stage.reservedConcurrency") &&
        appSst.includes("concurrency: { reserved: stage.reservedConcurrency }"),
      failures,
      "Lambda reserved concurrency is not stage-controlled.",
    );
    assert(
      appSst.includes('typeof stage.reservedConcurrency === "number"'),
      failures,
      "Reserved concurrency must be applied conditionally when configured.",
    );
    assert(appSst.includes("logging: { retention: stage.logRetention }"), failures, "Lambda log retention is missing.");
    assert(appSst.includes("new aws.cloudwatch.MetricAlarm"), failures, "CloudWatch alarms are missing.");
    assert(stageConfig.includes("reservedConcurrency:"), failures, "Stage config must define reserved concurrency.");

    return { ok: failures.length === 0, failures };
  } finally {
    process.chdir(previousCwd);
  }
}

function isDirectExecution() {
  const entry = process.argv[1];
  return Boolean(entry) && resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectExecution()) {
  const result = validateInfrastructureFiles();
  if (!result.ok) {
    console.error("Infrastructure validation failed:");
    for (const failure of result.failures) console.error(`- ${failure}`);
    process.exit(1);
  }
  console.log("Infrastructure validation passed.");
}
