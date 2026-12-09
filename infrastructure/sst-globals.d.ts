import type { LogRetention } from "./stages";

// Minimal ambient types for SST config files checked by
// `tsc -p infrastructure/tsconfig.json`.
//
// Rationale:
// - `.sst/platform` component sources are generated locally and use TypeScript
//   settings that conflict with this repository's base config; including them in
//   project typechecking produces non-actionable platform-internal errors.
// - These declarations document only the SST/Pulumi globals and resource shapes
//   actually used by `sst.config.ts` and `infrastructure/sst.config.ts` so the
//   repository configs remain typechecked without depending on generated files.

declare global {
  type PulumiOutput<T> = T | Promise<T> | { apply<U>(fn: (value: T) => U): PulumiOutput<U> };

  interface SstAppInput {
    stage?: string;
  }

  interface SstAppConfig {
    name: string;
    home: "aws" | "cloudflare" | "local";
    providers?: Record<string, unknown>;
    removal?: "remove" | "retain" | "retain-all";
  }

  interface SstConfig {
    app: (input?: SstAppInput) => SstAppConfig | Promise<SstAppConfig>;
    run: () => unknown | Promise<unknown>;
  }

  // Root `sst.config.ts` entrypoint provided by the SST platform.
  var $config: (config: SstConfig) => SstConfig;

  const $app: {
    readonly name: string;
    readonly stage: string;
  };

  // AWS provider global exposed by SST when `providers.aws` is configured.
  // Typed minimally to the Pulumi AWS resources used by this repo.
  const aws: {
    getCallerIdentity(args?: Record<string, unknown>): Promise<{
      accountId: string;
      arn: string;
      userId: string;
    }>;
    cloudwatch: {
      MetricAlarm: new (
        name: string,
        args?: Record<string, unknown>,
        opts?: unknown,
      ) => unknown;
      MetricFilter: new (
        name: string,
        args?: Record<string, unknown>,
        opts?: unknown,
      ) => unknown;
    };
    kms: {
      Key: new (
        name: string,
        args?: Record<string, unknown>,
        opts?: unknown,
      ) => {
        readonly id: PulumiOutput<string>;
        readonly keyId: PulumiOutput<string>;
        readonly arn: PulumiOutput<string>;
      };
      Alias: new (
        name: string,
        args?: Record<string, unknown>,
        opts?: unknown,
      ) => {
        readonly name: PulumiOutput<string>;
        readonly arn: PulumiOutput<string>;
      };
    };
  };

  namespace sst {
    class Secret {
      constructor(name: string);
      readonly value: PulumiOutput<string>;
    }

    namespace aws {
      interface FunctionResource {
        // Pulumi's Output<string> always exposes apply(); the loose
        // PulumiOutput alias above is kept for values only passed through.
        readonly name: { apply<U>(fn: (value: string) => U): PulumiOutput<U> };
        readonly arn?: PulumiOutput<string>;
      }

      class ApiGatewayV2 {
        constructor(name: string, args?: unknown, opts?: unknown);
        readonly url: PulumiOutput<string>;
        readonly nodes: {
          readonly api: {
            readonly id: PulumiOutput<string>;
          };
        };
        route(
          route: string,
          args: unknown,
          opts?: unknown,
        ): {
          readonly nodes: {
            readonly function: FunctionResource;
          };
        };
      }

      class Queue {
        constructor(name: string, args?: unknown, opts?: unknown);
        readonly url: PulumiOutput<string>;
        readonly arn: PulumiOutput<string>;
        subscribe(args: unknown, opts?: unknown): unknown;
      }

      class Cron {
        constructor(name: string, args?: unknown, opts?: unknown);
      }
    }
  }
}

// Keep imported type referenced so this remains a module with stable imports.
export type SstInfraLogRetention = LogRetention;

