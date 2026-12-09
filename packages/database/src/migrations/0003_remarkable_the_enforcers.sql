DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.webhook_events) THEN
    RAISE EXCEPTION 'migration 0003 requires an empty webhook_events table';
  END IF;
END
$$;--> statement-breakpoint
ALTER TABLE "webhook_events" DROP CONSTRAINT "webhook_events_provider_account_id_provider_accounts_id_fk";
--> statement-breakpoint
DROP INDEX "webhook_events_dedupe_uq";--> statement-breakpoint
ALTER TABLE "webhook_events" DROP COLUMN "raw_body";--> statement-breakpoint
ALTER TABLE "webhook_events" ADD COLUMN "raw_body" bytea NOT NULL;--> statement-breakpoint
ALTER TABLE "webhook_events" ADD COLUMN "connection_id" text NOT NULL;--> statement-breakpoint
ALTER TABLE "webhook_events" ADD COLUMN "environment" "connection_environment" NOT NULL;--> statement-breakpoint
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_connection_id_provider_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."provider_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_events_dedupe_uq" ON "webhook_events" USING btree ("connection_id","dedupe_key");--> statement-breakpoint
ALTER TABLE "webhook_events" DROP COLUMN "provider_account_id";--> statement-breakpoint
ALTER TABLE "webhook_events" DROP COLUMN "verification_status";--> statement-breakpoint
ALTER TABLE "webhook_events" DROP COLUMN "signature_validated_at";