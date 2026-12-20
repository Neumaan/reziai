CREATE TYPE "public"."account_state" AS ENUM('active', 'blocked', 'deletion_pending', 'erased');--> statement-breakpoint
CREATE TABLE "accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"state" "account_state" DEFAULT 'active' NOT NULL,
	"market" text,
	"adult_attested_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "accounts_deletion_state_check" CHECK (
    ("accounts"."deleted_at" is null or "accounts"."state" in ('deletion_pending', 'erased')) and
    ("accounts"."state" <> 'erased' or "accounts"."deleted_at" is not null)
  )
);
--> statement-breakpoint
CREATE TABLE "auth_identities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "auth_identities_provider_issuer_subject_key" UNIQUE("provider","issuer","subject")
);
--> statement-breakpoint
ALTER TABLE "auth_identities" ADD CONSTRAINT "auth_identities_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "accounts_pending_deletion_idx" ON "accounts" USING btree ("updated_at") WHERE "accounts"."state" = 'deletion_pending';--> statement-breakpoint
CREATE INDEX "auth_identities_account_idx" ON "auth_identities" USING btree ("account_id");