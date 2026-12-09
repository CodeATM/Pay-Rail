CREATE TYPE "public"."connection_environment" AS ENUM('test', 'live');--> statement-breakpoint
ALTER TYPE "public"."provider_name" ADD VALUE 'remita';--> statement-breakpoint
ALTER TYPE "public"."provider_name" ADD VALUE 'bachs';--> statement-breakpoint
CREATE TABLE "provider_connections" (
	"id" varchar(26) PRIMARY KEY NOT NULL,
	"public_id" varchar(7) NOT NULL,
	"business_id" varchar(26) NOT NULL,
	"provider" "provider_name" NOT NULL,
	"environment" "connection_environment" NOT NULL,
	"display_name" text NOT NULL,
	"external_account_id" text,
	"secret_ciphertext" text NOT NULL,
	"encrypted_data_key" text NOT NULL,
	"kms_key_arn" text NOT NULL,
	"status" "account_status" DEFAULT 'active' NOT NULL,
	"last_validated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "provider_connections" ADD CONSTRAINT "provider_connections_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "provider_connections_public_id_uq" ON "provider_connections" USING btree ("public_id");--> statement-breakpoint
CREATE INDEX "provider_connections_business_idx" ON "provider_connections" USING btree ("business_id");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_connections_business_provider_environment_uq" ON "provider_connections" USING btree ("business_id","provider","environment");