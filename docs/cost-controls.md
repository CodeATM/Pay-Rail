# Cost controls

This document records the repository-level cost protections added in Phase 2B
and the **manual** AWS Console steps that still need an operator. No AWS
resources were created or changed by this repository work.

## What is already enforced in code

| Control | Dev | Staging | Production | Why it matters |
| --- | --- | --- | --- | --- |
| API Gateway rate limit | 25 req/s | 100 req/s | 500 req/s | Caps sustained ingress per stage |
| API Gateway burst | 50 | 200 | 1000 | Caps short spikes |
| Lambda memory | 512 MB | 512 MB | 768 MB | Directly controls GB-second cost |
| Lambda timeout | 20 s | 20 s | 20 s | Caps worst-case duration |
| Lambda reserved concurrency | unreserved | 100 | 200 | Isolates staging/production; dev uses the account unreserved pool |
| Lambda log retention | 1 week | 2 weeks | 1 month | Reduces CloudWatch storage |
| API access-log retention | 1 week | 2 weeks | 1 month | Reduces CloudWatch storage |
| CloudWatch alarms | off | on | on | Detects errors, throttles, duration and 5XX responses early |

These values live in `infrastructure/stages.ts` and are applied through SST
3.19.3's supported properties. They are closed stage-map values: an unknown
stage fails before any resource is created. `dev` intentionally omits reserved
concurrency to avoid `PutFunctionConcurrency` failures on accounts whose
unreserved concurrency is at AWS's minimum (10). No provisioned concurrency,
custom domain, NAT, VPC or additional paid service is configured.

Alarms are created for `staging` and `production`:

- Lambda `Errors` > 5 in 5 minutes
- Lambda `Throttles` > 0 in 5 minutes
- Lambda average `Duration` > 10,000 ms over 5 minutes
- API Gateway `5XXError` > 5 in 5 minutes

CloudWatch alarms have a per-alarm-month charge. If
`PAYRAIL_ALARM_SNS_TOPIC_ARN` is not set, the alarms still exist but have no
notification action; set that variable to a stage-appropriate SNS topic ARN to
receive alerts. SNS delivery is separately billable.

## Tags used for cost attribution

SST-created API Gateway, Lambda and log-group resources receive:

```text
Project=PayRail
Environment=<development|staging|production>
ManagedBy=SST
Owner=PayRail
```

The CloudFormation control-plane resources use the same tag set with
`ManagedBy=CloudFormation`. This lets a cost allocation tag or cost category
split spend by `Project`, `Environment` and `Owner`.

## Manual AWS Budgets setup

AWS Budgets notify; they are **not hard limits** and do not stop resources from
being created. Create them in **AWS Console → Billing → AWS Budgets → Create
budget**:

1. Choose **Cost budget**, monthly, recurring, amount based on the agreed
   monthly ceiling (start with the current observed spend plus headroom).
2. Set alert thresholds at 50%, 80% and 100% of actual cost.
3. Add a second alert at 100% of **forecasted** cost.
4. Send notifications to an email distribution list or an SNS topic that has a
   verified subscription.
5. Repeat or use one budget with tags filtered to `Project = PayRail` if the
   account hosts other workloads.

Do not describe these budgets as hard caps. They only trigger notifications;
the stage limits above and operational review are what constrain usage.

## Manual Cost Anomaly Detection setup

In **AWS Console → Billing → Cost Anomaly Detection → Create monitor**:

1. Create a monitor for **AWS All Services**, or targeted monitors for
   `Amazon API Gateway`, `AWS Lambda`, `Amazon CloudWatch` and `Neon`-related
   external spend where available.
2. Choose an initial threshold (for example 10% deviation or a fixed dollar
   amount appropriate to the account).
3. Subscribe the same email/SNS destination used by the budgets.
4. Review detected anomalies weekly and after every production deployment.

Anomaly detection also notifies only; it does not disable resources.

## Existing resources that may still cost money

- The legacy `prod` SST stack and any resources in `eu-central-1` are not
  deleted by this configuration. Inventory them before considering removal.
- SST bootstrap resources (`sst-state-*`, `sst-asset-*`, `sst-asset` ECR, SSM
  parameters) are shared per account and region.
- Neon database and snapshot retention are billed outside AWS.

No cleanup, deletion, disablement or deployment was performed as part of this
work.

## Verification checklist for an operator

- [ ] Budgets created with 50/80/100% actual and 100% forecast alerts
- [ ] Cost Anomaly Detection monitor and subscribers configured
- [ ] `PAYRAIL_ALARM_SNS_TOPIC_ARN` set per environment that needs paging
- [ ] SNS subscriptions confirmed
- [ ] Legacy `prod` / `eu-central-1` resources inventoried, not deleted
- [ ] Cost dashboard reviewed after the first deployment to each environment
