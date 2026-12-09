# KYB database cleanup plan

Status: **planning only**. No migration was generated or applied for this cleanup, and no existing migration file was changed. This document describes the KYB database objects that must be removed by a human-authored migration if they were created outside the checked-in migration history.

The checked-in migrations (`0000_natural_psynapse.sql` and `0001_glamorous_adam_warlock.sql`) do not contain KYB objects. The KYB schema source was removed from the active Drizzle schema as part of the application cleanup; that source-only change does not drop anything from a live database.

## Objects to remove

### Enum

- `public.kyb_status` with values `pending`, `in_review`, `verified`, `rejected`.

### Business column and index

- `public.businesses.kyb_status` (formerly a non-null `kyb_status` enum with default `pending`).
- `public.businesses_kyb_status_idx`.

### Tables

- `public.kyb_submissions`, including:
  - Primary key on `id`.
  - `business_id` foreign key to `public.businesses(id)`.
  - `submitted_by_user_id` foreign key to `public.users(id)`.
  - `reviewer_user_id` foreign key to `public.users(id)`.
  - `kyb_submissions_business_version_uq` unique index on `(business_id, version)`.
  - `kyb_submissions_business_created_idx` index on `(business_id, created_at)`.
  - `kyb_submissions_status_idx` index on `status`.
  - KYB status column `status` using `public.kyb_status`.
- `public.kyb_submission_history`, including:
  - Primary key on `id`.
  - `submission_id` foreign key to `public.kyb_submissions(id)`.
  - `business_id` foreign key to `public.businesses(id)`.
  - `actor_id` foreign key to `public.users(id)`.
  - `kyb_submission_history_submission_idx` index on `(submission_id, created_at)`.
  - `kyb_submission_history_business_idx` index on `(business_id, created_at)`.
  - KYB status columns `from_status` and `to_status` using `public.kyb_status`.

## Dependency order

1. Confirm all active application code has stopped writing to or reading from KYB tables and columns. This code cleanup is complete; no further application dependency remains.
2. Drop `public.kyb_submission_history` before `public.kyb_submissions`. This removes the history-to-submission foreign key and its indexes with the table.
3. Drop `public.kyb_submissions`. This removes its business/user foreign keys and indexes with the table.
4. Drop `public.businesses_kyb_status_idx`, then `public.businesses.kyb_status`. Do not drop `public.businesses.id`, `public_id`, `status`, or any membership data.
5. Drop `public.kyb_status` last, after every column using it is gone.

## Data notes

- Preserve all non-KYB business, membership, invitation, API-key, provider-connection, and audit data.
- Existing `audit_logs` rows may include historical KYB action names or `kyb_submission` resource types. They have no foreign-key dependency on the KYB tables; retain or archive them according to the existing audit retention policy rather than treating them as a schema dependency.
- Review and back up any environment before applying the future migration. This plan does not authorize applying it.
