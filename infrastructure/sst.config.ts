/**
 * One API Gateway HTTP API in front of one Express Lambda. Resource logical
 * names are intentionally unchanged; SST scopes them by stage automatically.
 *
 * Type globals for this config are declared in `infrastructure/sst-globals.d.ts`.
 */
export async function defineInfrastructure() {
  // SST's config parser flags top-level imports anywhere in the config graph.
  const { getStageConfig } = await import("./stages");
  const stage = getStageConfig($app.stage as import("./stages").StageName | (string & {}));
  // An explicit HTTP API route is required so API Gateway can apply a
  // webhook-only route setting instead of only the shared default-route limit.
  const webhookRouteKey = "POST /webhooks/{provider}/{environment}/{publicId}";

  // No empty fallback: a missing DatabaseUrl must fail the deployment instead
  // of silently producing a Lambda that cannot connect to PostgreSQL.
  const databaseUrl = new sst.Secret("DatabaseUrl");

  // CI supplies retained, stage-specific execution roles so the deploy role
  // only needs PassRole for two known ARNs. API and worker permissions are
  // deliberately different; `sst dev` must use the same roles for parity.
  const apiRoleArn = requireRoleArn(
    process.env.PAYRAIL_API_LAMBDA_ROLE_ARN,
    `payrail-api-execution-${stage.environment}`,
    "PAYRAIL_API_LAMBDA_ROLE_ARN",
    stage.name,
  );
  const workerRoleArn = requireRoleArn(
    process.env.PAYRAIL_WORKER_LAMBDA_ROLE_ARN,
    `payrail-worker-execution-${stage.environment}`,
    "PAYRAIL_WORKER_LAMBDA_ROLE_ARN",
    stage.name,
  );

  const corsOrigins = parseCorsOrigins(process.env.PAYRAIL_CORS_ORIGINS);
  const alarmActions = process.env.PAYRAIL_ALARM_SNS_TOPIC_ARN
    ? [process.env.PAYRAIL_ALARM_SNS_TOPIC_ARN]
    : undefined;

  // Provider credentials are encrypted with a stage-scoped KMS key managed by
  // SST, alongside the email queue. The key policy is the only place that grants
  // KMS access; the retained API role has no inline kms:* statement.
  const callerIdentity = await aws.getCallerIdentity({});
  const credentialContextCondition = {
    Null: { "kms:EncryptionContextKeys": false },
    "ForAllValues:StringEquals": {
      "kms:EncryptionContextKeys": ["businessId", "connectionId", "provider"],
    },
    StringLike: {
      "kms:EncryptionContext:businessId": "??????????????????????????",
      "kms:EncryptionContext:connectionId": "??????????????????????????",
    },
    StringEquals: {
      "kms:EncryptionContext:provider": ["paystack", "flutterwave", "remita", "bachs"],
    },
  };
  const providerCredentialsKey = new aws.kms.Key("ProviderCredentialsKey", {
    description: `PayRail provider credential envelopes for ${stage.name}`,
    enableKeyRotation: true,
    policy: JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        {
          Sid: "AllowAccountKeyAdministration",
          Effect: "Allow",
          Principal: { AWS: `arn:aws:iam::${callerIdentity.accountId}:root` },
          Action: "kms:*",
          Resource: "*",
        },
        {
          Sid: "AllowApiGenerateDataKeyOnly",
          Effect: "Allow",
          Principal: { AWS: apiRoleArn },
          Action: "kms:GenerateDataKey",
          Resource: "*",
          Condition: credentialContextCondition,
        },
        {
          Sid: "AllowApiCredentialDecryptionOnly",
          Effect: "Allow",
          Principal: { AWS: apiRoleArn },
          Action: "kms:Decrypt",
          Resource: "*",
          Condition: credentialContextCondition,
        },
      ],
    }),
    tags: stage.tags,
  });
  const providerCredentialsAlias = new aws.kms.Alias("ProviderCredentialsAlias", {
    name: `alias/payrail-provider-credentials-${stage.name}`,
    targetKeyId: providerCredentialsKey.keyId,
  });

  const api = new sst.aws.ApiGatewayV2("PayrailHttpApi", {
    cors:
      corsOrigins.length === 0
        ? false
        : {
            allowOrigins: corsOrigins,
            allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
            allowHeaders: ["Content-Type", "X-Request-Id", "X-CSRF-Token"],
            allowCredentials: true,
            maxAge: 600,
          },
    accessLog: { retention: stage.logRetention },
    transform: {
      api: { tags: stage.tags },
      stage: {
        tags: stage.tags,
        defaultRouteSettings: {
          throttlingRateLimit: stage.apiThrottleRate,
          throttlingBurstLimit: stage.apiThrottleBurst,
        },
        routeSettings: {
          [webhookRouteKey]: {
            throttlingRateLimit: stage.webhookThrottleRate,
            throttlingBurstLimit: stage.webhookThrottleBurst,
          },
        },
      },
      logGroup: { tags: stage.tags },
    },
  });

  // One shared email queue. Producers publish complete typed events; the
  // notification worker is the only component that calls Resend.
  const emailQueue = new sst.aws.Queue("EmailProcessingQueue", {
    fifo: false,
    visibilityTimeout: "30 seconds",
    transform: {
      queue: {
        tags: stage.tags,
        queueName: `EmailProcessingQueue-${stage.name}`,
        receiveWaitTimeSeconds: 20,
        messageRetentionSeconds: 345600, // 4 days
      },
    },
  });

  const resendApiKey = new sst.Secret("ResendApiKey");

  const emailWorker = emailQueue.subscribe(
    {
      handler: "apps/workers/src/lambda/process-email.lambda.handler",
      role: workerRoleArn,
      environment: {
        NODE_ENV: stage.nodeEnv,
        LOG_LEVEL: stage.logLevel,
        STAGE_NAME: stage.name,
        RESEND_API_KEY: resendApiKey.value,
        EMAIL_FROM: process.env.EMAIL_FROM ?? "",
        APP_BASE_URL: process.env.APP_BASE_URL ?? "",
      },
      memory: "512 MB",
      timeout: "10 seconds",
      logging: { retention: stage.logRetention },
      tags: stage.tags,
      runtime: "nodejs22.x",
    },
    {
      batch: {
        size: 10,
        partialResponses: true,
      },
      transform: {
        eventSourceMapping: {
          functionResponseTypes: ["ReportBatchItemFailures"],
          maximumBatchingWindowInSeconds: 5,
        },
      },
    },
  );

  // A single Express handler owns routing on both API Gateway routes. API
  // Lambda must not require Resend credentials or send emails directly.
  const apiHandler = {
    handler: "apps/api/src/handler.handler",
    role: apiRoleArn,
    environment: {
      DATABASE_URL: databaseUrl.value,
      NODE_ENV: stage.nodeEnv,
      LOG_LEVEL: stage.logLevel,
      ...(process.env.LOG_ERROR_DETAILS
        ? { LOG_ERROR_DETAILS: process.env.LOG_ERROR_DETAILS }
        : {}),
      TRUSTED_ORIGINS: corsOrigins.join(","),
      API_BASE_URL: api.url,
      EMAIL_QUEUE_URL: emailQueue.url,
      PROVIDER_CREDENTIALS_KMS_KEY_ID: providerCredentialsAlias.name,
      STAGE_NAME: stage.name,
    },
    permissions: [
      {
        actions: ["sqs:SendMessage", "sqs:GetQueueAttributes", "sqs:GetQueueUrl"],
        resources: [emailQueue.arn],
      },
    ],
    nodejs: {
      install: ["pg", "argon2"],
    },
    memory: stage.lambdaMemory,
    timeout: stage.lambdaTimeout,
    logging: { retention: stage.logRetention },
    ...(typeof stage.reservedConcurrency === "number"
      ? { concurrency: { reserved: stage.reservedConcurrency } }
      : {}),
    tags: stage.tags,
    runtime: "nodejs22.x",
  };
  const route = api.route("$default", apiHandler);
  // Point the explicit webhook route at the same Lambda so throttling is the
  // only behavioral difference and monitoring still tracks one function.
  api.route(webhookRouteKey, route.nodes.function.arn);

  if (stage.monitoringEnabled) {
    createMonitoring({
      stage: stage.name,
      apiId: api.nodes.api.id,
      functionName: route.nodes.function.name,
      logGroupName: route.nodes.function.name.apply((name) => `/aws/lambda/${name}`),
      tags: stage.tags,
      alarmActions,
    });
  }

  return {
    apiUrl: api.url,
    emailQueueUrl: emailQueue.url,
    providerCredentialsAliasName: providerCredentialsAlias.name,
  };
}

function requireRoleArn(
  value: string | undefined,
  expectedRoleName: string,
  variableName: string,
  stageName: string,
): string {
  if (!value) {
    throw new Error(`${variableName} is required; deploy the role stack for stage ${stageName}.`);
  }
  const pattern = new RegExp(`^arn:aws:iam::\\d{12}:role/${expectedRoleName}$`);
  if (!pattern.test(value)) {
    throw new Error(`${variableName} must be ${expectedRoleName} for stage ${stageName}.`);
  }
  return value;
}

function parseCorsOrigins(value: string | undefined): string[] {
  if (!value) return [];
  const origins = value
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  for (const origin of origins) {
    if (origin === "*") {
      throw new Error("PAYRAIL_CORS_ORIGINS must not contain wildcard origins.");
    }
    const parsed = new URL(origin);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.origin !== origin) {
      throw new Error(`PAYRAIL_CORS_ORIGINS contains an invalid origin: ${origin}`);
    }
  }
  return origins;
}

function createMonitoring(input: {
  stage: string;
  apiId: unknown;
  functionName: unknown;
  logGroupName: PulumiOutput<string>;
  tags: Record<string, string>;
  alarmActions?: string[];
}) {
  // M4 has no merchant-facing rejection UI. Turn the allow-listed structured
  // `webhook.rejected` log lines into a custom metric so operators still see
  // misconfigured secrets and bad signature headers.
  new aws.cloudwatch.MetricFilter("PayrailWebhookRejectedMetricFilter", {
    logGroupName: input.logGroupName,
    filterPattern: '{ $.event = "webhook.rejected" }',
    metricNamespace: "PayRail",
    metricName: "WebhookRejected",
    metricValue: "1",
    defaultValue: 0,
  });

  const alarms: Array<{
    suffix: string;
    description: string;
    namespace: string;
    metricName: string;
    dimensions?: Record<string, unknown>;
    statistic: string;
    threshold: number;
    period: number;
  }> = [
    {
      suffix: "lambda-errors",
      description: "PayRail Lambda errors",
      namespace: "AWS/Lambda",
      metricName: "Errors",
      dimensions: { FunctionName: input.functionName },
      statistic: "Sum",
      threshold: 5,
      period: 300,
    },
    {
      suffix: "lambda-throttles",
      description: "PayRail Lambda throttles",
      namespace: "AWS/Lambda",
      metricName: "Throttles",
      dimensions: { FunctionName: input.functionName },
      statistic: "Sum",
      threshold: 0,
      period: 300,
    },
    {
      suffix: "lambda-duration",
      description: "PayRail Lambda average duration",
      namespace: "AWS/Lambda",
      metricName: "Duration",
      dimensions: { FunctionName: input.functionName },
      statistic: "Average",
      threshold: 10_000,
      period: 300,
    },
    {
      suffix: "api-5xx",
      description: "PayRail API Gateway 5XX responses",
      namespace: "AWS/ApiGateway",
      metricName: "5XXError",
      dimensions: { ApiId: input.apiId, Stage: "$default" },
      statistic: "Sum",
      threshold: 5,
      period: 300,
    },
    {
      suffix: "webhook-rejected",
      description: "PayRail rejected provider webhooks",
      namespace: "PayRail",
      metricName: "WebhookRejected",
      statistic: "Sum",
      threshold: 5,
      period: 300,
    },
  ];

  for (const alarm of alarms) {
    new aws.cloudwatch.MetricAlarm(`Payrail${alarm.suffix.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())}`, {
      name: `payrail-${input.stage}-${alarm.suffix}`,
      alarmDescription: alarm.description,
      comparisonOperator: "GreaterThanThreshold",
      evaluationPeriods: 1,
      period: alarm.period,
      statistic: alarm.statistic,
      namespace: alarm.namespace,
      metricName: alarm.metricName,
      ...(alarm.dimensions ? { dimensions: alarm.dimensions } : {}),
      threshold: alarm.threshold,
      treatMissingData: "notBreaching",
      ...(input.alarmActions ? { alarmActions: input.alarmActions } : {}),
      tags: input.tags,
    });
  }
}
