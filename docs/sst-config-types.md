# SST config typechecking

This note documents the TypeScript type errors/issues found in PayRail SST configuration files and how they were fixed.

## Scope

- `sst.config.ts` (root SST app config)
- `infrastructure/sst.config.ts` (stage-scoped infrastructure/resources)
- `infrastructure/stages.ts`
- `infrastructure/tsconfig.json` (typecheck project for SST configs)
- `sst-env.d.ts` (SST resource typing declarations)

`docs/` contains Markdown documentation only (no `.ts`/`.tsx` sources), so no TypeScript type errors were present in documentation source files.

## Issues found

1. **SST configs were not covered by repository typechecking**
   - `infrastructure/tsconfig.json` previously included only `stages.ts`, so `sst.config.ts` and `infrastructure/sst.config.ts` were outside the configured TypeScript project.
   - Root `npm run typecheck` runs workspace typechecks plus `tsc --noEmit -p infrastructure/tsconfig.json`; extending that project to the actual config files exposed/fixed config typing gaps.

2. **Generated SST platform sources caused non-actionable type errors when referenced**
   - `infrastructure/sst.config.ts` referenced `../.sst/platform/config.d.ts` to obtain SST globals.
   - That reference transitively loaded `.sst/platform/src/components/**` generated sources. Under this repository's base compiler options (`verbatimModuleSyntax`, `noImplicitOverride`, strict settings), those generated platform internals produced many errors unrelated to PayRail code and are not appropriate to typecheck as part of this repo.

3. **Missing/implicit ambient typings for SST config globals and resources**
   - The configs rely on SST-provided globals such as `$config`, `$app`, `sst.*` resource constructors, and the configured AWS provider global (`aws.cloudwatch.MetricAlarm`).
   - Without a repo-controlled declaration surface (and with `.sst` generated/gitignored), these shapes were not reliably typed in project typechecking.

4. **Stale SST resource declarations**
   - `sst-env.d.ts` did not include current resource declarations (`DatabaseUrl`, `EmailProcessingQueue`, `PayrailHttpApi`, `ResendApiKey`), leaving resource typings out of sync with `infrastructure/sst.config.ts`.

## Fixes applied

- **Typecheck project coverage:** `infrastructure/tsconfig.json` now includes `sst.config.ts`, `stages.ts`, `../sst.config.ts`, and `infrastructure/sst-globals.d.ts` (with `noEmit`) so repository SST configs are typechecked by `npm run typecheck`.
- **Local, documented SST config typings:** added `infrastructure/sst-globals.d.ts` with minimal ambient declarations for the subset of SST/Pulumi globals and resource shapes used by this repository's configs (`$config`, `$app`, `sst.Secret`, `sst.aws.ApiGatewayV2/Queue/Cron`, and `aws.cloudwatch.MetricAlarm`). This avoids pulling generated `.sst/platform` component sources into typechecking while documenting the expected config surface.
- **Config cleanup:** removed the platform config triple-slash reference from `infrastructure/sst.config.ts` and aligned monitoring/resource typing to the documented ambient shapes so the config typechecks without unresolved external provider type imports.
- **Resource typing sync:** updated `sst-env.d.ts` to include the current resources/secrets defined in infrastructure, keeping declared resource types consistent with the producer-direct email queue and notification worker config.

## Validation

Run:

```bash
npm run typecheck
```

This executes workspace typechecks and `tsc --noEmit -p infrastructure/tsconfig.json` for the SST configs.

## Notes and limitations

- `.sst/` is generated and gitignored; generated platform internals are intentionally excluded from repository typechecking.
- `infrastructure/sst-globals.d.ts` is a minimal, repo-maintained typing shim for the config APIs currently in use; if SST APIs/resources used by configs change, update this file alongside the config.
- `sst-env.d.ts` is typically SST-generated. It was updated in-repo to reflect implemented resources; after future SST generation/deploy workflows, verify it still matches declared infrastructure and regenerate/reconcile as appropriate (without making unapproved deployment or AWS/SST secret changes).
