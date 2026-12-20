CREATE TYPE "public"."governance_environment" AS ENUM('development', 'test', 'staging', 'production');--> statement-breakpoint
CREATE TABLE "operator_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" "governance_environment" NOT NULL,
	"actor_id" uuid NOT NULL,
	"action_kind" text NOT NULL,
	"target_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"request_digest" text NOT NULL,
	"reason" text NOT NULL,
	"change_summary" jsonb NOT NULL,
	"result_code" text NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operator_actions_request" UNIQUE("environment","actor_id","action_kind","request_id")
);
--> statement-breakpoint
CREATE TABLE "privileged_role_assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" "governance_environment" NOT NULL,
	"account_id" uuid NOT NULL,
	"role_id" text NOT NULL,
	"role_kind" text NOT NULL,
	"granted_by" uuid NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_by" uuid,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "privileged_roles_known_kind" CHECK ("privileged_role_assignments"."role_kind" in ('founder', 'operator')),
	CONSTRAINT "privileged_roles_revocation_pair" CHECK (("privileged_role_assignments"."revoked_at" is null) = ("privileged_role_assignments"."revoked_by" is null))
);
--> statement-breakpoint
CREATE TABLE "release_owner_designations" (
	"environment" "governance_environment" PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "release_owner_positive_version" CHECK ("release_owner_designations"."version" > 0)
);
--> statement-breakpoint
ALTER TABLE "operator_actions" ADD CONSTRAINT "operator_actions_actor_id_accounts_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "privileged_role_assignments" ADD CONSTRAINT "privileged_role_assignments_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "privileged_role_assignments" ADD CONSTRAINT "privileged_role_assignments_granted_by_accounts_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "privileged_role_assignments" ADD CONSTRAINT "privileged_role_assignments_revoked_by_accounts_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_owner_designations" ADD CONSTRAINT "release_owner_designations_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "operator_actions_single_bootstrap" ON "operator_actions" USING btree ("environment") WHERE "operator_actions"."action_kind" = 'bootstrap';--> statement-breakpoint
CREATE INDEX "operator_actions_history" ON "operator_actions" USING btree ("environment","occurred_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "privileged_roles_one_active" ON "privileged_role_assignments" USING btree ("environment","account_id","role_id") WHERE "privileged_role_assignments"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "privileged_roles_environment_history" ON "privileged_role_assignments" USING btree ("environment","role_id");--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'resume_governance_runtime') THEN
    CREATE ROLE resume_governance_runtime NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'resume_governance_bootstrap') THEN
    CREATE ROLE resume_governance_bootstrap NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint
CREATE SCHEMA governance_access;
--> statement-breakpoint
REVOKE ALL ON SCHEMA governance_access FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA governance_access, identity_access TO resume_governance_runtime, resume_governance_bootstrap;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION identity_access.resolve_clerk_identity(text, text, boolean) TO resume_governance_runtime;
--> statement-breakpoint
CREATE FUNCTION governance_access.active_accounts(bound_issuer text, requested_ids uuid[])
RETURNS SETOF uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Account locks precede provider link locks, and each set uses stable primary key order.
  PERFORM a.id FROM public.accounts a WHERE a.id = ANY(requested_ids) ORDER BY a.id FOR SHARE;
  PERFORM i.id FROM public.auth_identities i
    WHERE i.account_id = ANY(requested_ids) AND i.provider = 'clerk' AND i.issuer = bound_issuer
    ORDER BY i.account_id, i.id FOR SHARE;
  RETURN QUERY SELECT a.id FROM public.accounts a
    WHERE a.id = ANY(requested_ids) AND a.state = 'active' AND a.deleted_at IS NULL
      AND EXISTS (SELECT FROM public.auth_identities i WHERE i.account_id = a.id
        AND i.provider = 'clerk' AND i.issuer = bound_issuer AND i.revoked_at IS NULL);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.active_accounts(text, uuid[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION governance_access.active_accounts(text, uuid[]) TO resume_governance_runtime, resume_governance_bootstrap;
--> statement-breakpoint
GRANT SELECT, INSERT ON privileged_role_assignments, operator_actions TO resume_governance_runtime, resume_governance_bootstrap;
--> statement-breakpoint
GRANT UPDATE (revoked_by, revoked_at) ON privileged_role_assignments TO resume_governance_runtime;
--> statement-breakpoint
GRANT SELECT ON release_owner_designations TO resume_governance_runtime, resume_governance_bootstrap;
--> statement-breakpoint
GRANT UPDATE (account_id, version, assigned_at) ON release_owner_designations TO resume_governance_runtime;
--> statement-breakpoint
GRANT INSERT ON release_owner_designations TO resume_governance_bootstrap;
--> statement-breakpoint
CREATE FUNCTION governance_access.guard_assignment_revocation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.revoked_by IS NULL THEN
    RAISE EXCEPTION 'Invalid assignment revocation' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER governance_assignment_revocation
BEFORE UPDATE OF revoked_at, revoked_by ON privileged_role_assignments
FOR EACH ROW EXECUTE FUNCTION governance_access.guard_assignment_revocation();
