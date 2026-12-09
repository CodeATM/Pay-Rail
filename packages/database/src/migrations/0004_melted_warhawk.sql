DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.webhook_events) THEN
    RAISE EXCEPTION 'migration 0004 requires an empty webhook_events table';
  END IF;
END
$$;--> statement-breakpoint
CREATE UNIQUE INDEX "provider_connections_id_provider_environment_uq" ON "provider_connections" USING btree ("id","provider","environment");--> statement-breakpoint
ALTER TABLE "webhook_events" DROP CONSTRAINT "webhook_events_connection_id_provider_connections_id_fk";
--> statement-breakpoint
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_connection_identity_fk" FOREIGN KEY ("connection_id","provider","environment") REFERENCES "public"."provider_connections"("id","provider","environment") ON DELETE cascade ON UPDATE no action;