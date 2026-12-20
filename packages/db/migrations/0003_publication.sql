CREATE TABLE "active_config_publications" (
	"environment" "governance_environment" PRIMARY KEY NOT NULL,
	"publication_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "config_bootstrap_approvals" (
	"environment" "governance_environment" NOT NULL,
	"deployment_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"approver_id" uuid NOT NULL,
	"executor" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"plan" jsonb NOT NULL,
	"consumed_audit_id" uuid,
	CONSTRAINT "config_bootstrap_approvals_environment_deployment_id_request_id_pk" PRIMARY KEY("environment","deployment_id","request_id"),
	CONSTRAINT "config_bootstrap_approvals_consumed_audit_id_unique" UNIQUE("consumed_audit_id"),
	CONSTRAINT "bootstrap_approval_reference" UNIQUE("environment","deployment_id","reference"),
	CONSTRAINT "bootstrap_approval_local_only" CHECK ("config_bootstrap_approvals"."environment" in ('test', 'development'))
);
--> statement-breakpoint
CREATE TABLE "catalog_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" "governance_environment" NOT NULL,
	"version" integer NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_version_per_environment" UNIQUE("environment","version"),
	CONSTRAINT "catalog_id_per_environment" UNIQUE("environment","id"),
	CONSTRAINT "catalog_positive_version" CHECK ("catalog_versions"."version" > 0)
);
--> statement-breakpoint
CREATE TABLE "config_publications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" "governance_environment" NOT NULL,
	"version" integer NOT NULL,
	"settings_id" uuid NOT NULL,
	"catalog_id" uuid NOT NULL,
	"prior_id" uuid,
	"audit_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "config_publications_audit_id_unique" UNIQUE("audit_id"),
	CONSTRAINT "publication_version_per_environment" UNIQUE("environment","version"),
	CONSTRAINT "publication_id_per_environment" UNIQUE("environment","id"),
	CONSTRAINT "publication_prior_required" CHECK ("config_publications"."version" > 0 and ("config_publications"."version" = 1) = ("config_publications"."prior_id" is null))
);
--> statement-breakpoint
CREATE TABLE "governance_founder_eligibility" (
	"environment" "governance_environment" NOT NULL,
	"deployment_id" text NOT NULL,
	"account_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "governance_founder_eligibility_environment_deployment_id_account_id_pk" PRIMARY KEY("environment","deployment_id","account_id"),
	CONSTRAINT "founder_eligibility_local_only" CHECK ("governance_founder_eligibility"."environment" in ('test', 'development'))
);
--> statement-breakpoint
CREATE TABLE "identity_qualifications" (
	"environment" "governance_environment" NOT NULL,
	"deployment_id" text NOT NULL,
	"id" text NOT NULL,
	"evidence" jsonb NOT NULL,
	CONSTRAINT "identity_qualifications_environment_deployment_id_id_pk" PRIMARY KEY("environment","deployment_id","id"),
	CONSTRAINT "identity_qualification_local_only" CHECK ("identity_qualifications"."environment" in ('test', 'development'))
);
--> statement-breakpoint
CREATE TABLE "outbox_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" "governance_environment" NOT NULL,
	"event_kind" text NOT NULL,
	"aggregate_id" uuid NOT NULL,
	"dedupe_key" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "outbox_events_dedupe_key_unique" UNIQUE("dedupe_key"),
	CONSTRAINT "outbox_publication_event" UNIQUE("environment","event_kind","aggregate_id"),
	CONSTRAINT "outbox_publication_kind" CHECK ("outbox_events"."event_kind" = 'configuration.published')
);
--> statement-breakpoint
CREATE TABLE "settings_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" "governance_environment" NOT NULL,
	"version" integer NOT NULL,
	"schema_version" integer NOT NULL,
	"settings" jsonb NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"supersedes_id" uuid,
	CONSTRAINT "settings_version_per_environment" UNIQUE("environment","version"),
	CONSTRAINT "settings_id_per_environment" UNIQUE("environment","id"),
	CONSTRAINT "settings_positive_versions" CHECK ("settings_versions"."version" > 0 and "settings_versions"."schema_version" > 0)
);
--> statement-breakpoint
ALTER TABLE "operator_actions" ADD CONSTRAINT "operator_action_id_per_environment" UNIQUE("environment","id");--> statement-breakpoint
ALTER TABLE "active_config_publications" ADD CONSTRAINT "active_publication" FOREIGN KEY ("environment","publication_id") REFERENCES "public"."config_publications"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_bootstrap_approvals" ADD CONSTRAINT "config_bootstrap_approvals_approver_id_accounts_id_fk" FOREIGN KEY ("approver_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_bootstrap_approvals" ADD CONSTRAINT "bootstrap_approval_consumption" FOREIGN KEY ("environment","consumed_audit_id") REFERENCES "public"."operator_actions"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_versions" ADD CONSTRAINT "catalog_versions_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_publications" ADD CONSTRAINT "publication_settings" FOREIGN KEY ("environment","settings_id") REFERENCES "public"."settings_versions"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_publications" ADD CONSTRAINT "publication_catalog" FOREIGN KEY ("environment","catalog_id") REFERENCES "public"."catalog_versions"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_publications" ADD CONSTRAINT "publication_prior" FOREIGN KEY ("environment","prior_id") REFERENCES "public"."config_publications"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_publications" ADD CONSTRAINT "publication_audit" FOREIGN KEY ("environment","audit_id") REFERENCES "public"."operator_actions"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_founder_eligibility" ADD CONSTRAINT "governance_founder_eligibility_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_publication" FOREIGN KEY ("environment","aggregate_id") REFERENCES "public"."config_publications"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settings_versions" ADD CONSTRAINT "settings_versions_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settings_versions" ADD CONSTRAINT "settings_supersedes" FOREIGN KEY ("environment","supersedes_id") REFERENCES "public"."settings_versions"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outbox_available" ON "outbox_events" USING btree ("state","available_at");
--> statement-breakpoint
GRANT SELECT ON settings_versions, catalog_versions, config_publications, active_config_publications,
  outbox_events TO resume_governance_runtime, resume_governance_bootstrap;
--> statement-breakpoint
GRANT SELECT (environment, deployment_id, consumed_audit_id) ON config_bootstrap_approvals TO resume_governance_runtime;
--> statement-breakpoint
GRANT SELECT ON config_bootstrap_approvals TO resume_governance_bootstrap;
--> statement-breakpoint
GRANT INSERT ON settings_versions, config_publications, outbox_events TO resume_governance_runtime, resume_governance_bootstrap;
--> statement-breakpoint
GRANT INSERT ON catalog_versions, active_config_publications TO resume_governance_bootstrap;
--> statement-breakpoint
GRANT UPDATE (publication_id) ON active_config_publications TO resume_governance_runtime;
--> statement-breakpoint
GRANT UPDATE (consumed_audit_id) ON config_bootstrap_approvals TO resume_governance_bootstrap;
--> statement-breakpoint
CREATE FUNCTION governance_access.guard_bootstrap_consumption() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.consumed_audit_id IS NOT NULL OR NEW.consumed_audit_id IS NULL OR NOT EXISTS (
    SELECT FROM public.operator_actions a WHERE a.id = NEW.consumed_audit_id
      AND a.environment = NEW.environment AND a.action_kind = 'bootstrap'
      AND a.request_id = NEW.request_id AND a.actor_id = NEW.approver_id
  ) THEN
    RAISE EXCEPTION 'Invalid bootstrap consumption' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER config_bootstrap_consumption
BEFORE UPDATE OF consumed_audit_id ON config_bootstrap_approvals
FOR EACH ROW EXECUTE FUNCTION governance_access.guard_bootstrap_consumption();
--> statement-breakpoint
CREATE FUNCTION governance_access.lock_identity_qualification(bound_environment public.governance_environment,
  bound_deployment text, requested_id text)
RETURNS jsonb
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT evidence FROM public.identity_qualifications
  WHERE environment = bound_environment AND deployment_id = bound_deployment AND id = requested_id FOR SHARE
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.lock_identity_qualification(public.governance_environment, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION governance_access.lock_identity_qualification(public.governance_environment, text, text)
  TO resume_governance_runtime, resume_governance_bootstrap;
--> statement-breakpoint
CREATE FUNCTION governance_access.lock_founder_evidence(bound_environment public.governance_environment,
  bound_deployment text, requested_account uuid)
RETURNS text
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT reference FROM public.governance_founder_eligibility
  WHERE environment = bound_environment AND deployment_id = bound_deployment AND account_id = requested_account
    AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > clock_timestamp()) FOR SHARE
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.lock_founder_evidence(public.governance_environment, text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION governance_access.lock_founder_evidence(public.governance_environment, text, uuid)
  TO resume_governance_runtime, resume_governance_bootstrap;
