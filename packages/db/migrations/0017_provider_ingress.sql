ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_merchant_receipt" UNIQUE("merchant_account_id","id");
--> statement-breakpoint
CREATE TABLE "commerce_access"."provider_dispute_versions" (
        "environment" "governance_environment" NOT NULL,
        "merchant_account_id" uuid NOT NULL,
        "transaction_ref" text NOT NULL,
        "case_ref" text NOT NULL,
        "verified_version" timestamp with time zone NOT NULL,
        "event_type" text NOT NULL,
        "facts" jsonb NOT NULL,
        "proof_digest" "bytea" NOT NULL,
        "event_id" uuid NOT NULL,
        CONSTRAINT "provider_dispute_versions_pkey" PRIMARY KEY("environment","merchant_account_id","transaction_ref","case_ref","verified_version"),
        CONSTRAINT "provider_dispute_event_unique" UNIQUE("event_id"),
        CONSTRAINT "provider_dispute_version_shape" CHECK ("commerce_access"."provider_dispute_versions"."environment" IN ('test', 'development')
    AND octet_length("commerce_access"."provider_dispute_versions"."transaction_ref") BETWEEN 1 AND 256
    AND octet_length("commerce_access"."provider_dispute_versions"."case_ref") BETWEEN 1 AND 256 AND isfinite("commerce_access"."provider_dispute_versions"."verified_version")
    AND "commerce_access"."provider_dispute_versions"."event_type" IN ('dispute.opened', 'dispute.won', 'dispute.lost')
    AND jsonb_typeof("commerce_access"."provider_dispute_versions"."facts") = 'object' AND octet_length("commerce_access"."provider_dispute_versions"."facts"::text) <= 1024
    AND octet_length("commerce_access"."provider_dispute_versions"."proof_digest") = 32)
);
--> statement-breakpoint
CREATE TABLE "commerce_access"."provider_ingress_observations" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
        "environment" "governance_environment" NOT NULL,
        "merchant_account_id" uuid NOT NULL,
        "provider_event_id" text NOT NULL,
        "source" text NOT NULL,
        "provider_type" text NOT NULL,
        "transaction_ref" text NOT NULL,
        "occurred_at" timestamp with time zone NOT NULL,
        "provider_version" timestamp with time zone,
        "payload_digest" "bytea" NOT NULL,
        "reason" text NOT NULL,
        "observed_facts" jsonb NOT NULL,
        "original_event_id" uuid,
        "original_observation_id" uuid,
        "canonical_dispute_event_id" uuid,
        "received_at" timestamp with time zone NOT NULL,
        CONSTRAINT "provider_observation_merchant_id" UNIQUE("merchant_account_id","id"),
        CONSTRAINT "provider_observation_variant_key" UNIQUE NULLS NOT DISTINCT("merchant_account_id","provider_event_id","provider_type","transaction_ref","occurred_at","provider_version","payload_digest","reason","observed_facts","original_event_id","original_observation_id","canonical_dispute_event_id"),
        CONSTRAINT "provider_observation_shape" CHECK ("commerce_access"."provider_ingress_observations"."environment" IN ('test', 'development')
    AND (("commerce_access"."provider_ingress_observations"."source" = 'webhook' AND "commerce_access"."provider_ingress_observations"."provider_event_id" ~ '^dodo:w:[0-9a-f]{64}$')
      OR ("commerce_access"."provider_ingress_observations"."source" = 'reconciliation' AND "commerce_access"."provider_ingress_observations"."provider_event_id" ~ '^dodo:r:[0-9a-f]{64}$'))
    AND "commerce_access"."provider_ingress_observations"."provider_type" ~ '^[a-z][a-z0-9_.]{0,63}$'
    AND octet_length("commerce_access"."provider_ingress_observations"."transaction_ref") BETWEEN 1 AND 256
    AND octet_length("commerce_access"."provider_ingress_observations"."payload_digest") = 32
    AND isfinite("commerce_access"."provider_ingress_observations"."occurred_at") AND isfinite("commerce_access"."provider_ingress_observations"."received_at")
    AND ("commerce_access"."provider_ingress_observations"."provider_version" IS NULL OR isfinite("commerce_access"."provider_ingress_observations"."provider_version"))
    AND num_nonnulls("commerce_access"."provider_ingress_observations"."original_event_id", "commerce_access"."provider_ingress_observations"."original_observation_id") <= 1
    AND (("commerce_access"."provider_ingress_observations"."reason" = 'identity_conflict') = (num_nonnulls("commerce_access"."provider_ingress_observations"."original_event_id", "commerce_access"."provider_ingress_observations"."original_observation_id") = 1))
    AND (("commerce_access"."provider_ingress_observations"."reason" IN ('equivalent_dispute_version','dispute_version_conflict')) = ("commerce_access"."provider_ingress_observations"."canonical_dispute_event_id" IS NOT NULL))
    AND "commerce_access"."provider_ingress_observations"."reason" IN ('unsupported_tax','refund_total_unverified','dispute_outcome_unverified',
      'provider_version_unverified','identity_conflict','equivalent_dispute_version','dispute_version_conflict')
    AND jsonb_typeof("commerce_access"."provider_ingress_observations"."observed_facts") = 'object' AND octet_length("commerce_access"."provider_ingress_observations"."observed_facts"::text) <= 1024)
);
--> statement-breakpoint
CREATE TABLE "commerce_access"."provider_merchant_bindings" (
        "environment" "governance_environment" NOT NULL,
        "deployment_id" text NOT NULL,
        "merchant_account_id" uuid NOT NULL,
        "provider" text NOT NULL,
        "api_credential_ref" text NOT NULL,
        "webhook_secret_ref" text NOT NULL,
        "generation" bigint NOT NULL,
        "evidence_class" text NOT NULL,
        "provisioning_ref" text NOT NULL,
        "revoked_at" timestamp with time zone,
        CONSTRAINT "provider_merchant_bindings_pkey" PRIMARY KEY("environment","deployment_id","merchant_account_id"),
        CONSTRAINT "provider_merchant_binding_shape" CHECK ("commerce_access"."provider_merchant_bindings"."environment" IN ('test', 'development')
    AND "commerce_access"."provider_merchant_bindings"."deployment_id" ~ '^[a-z0-9][a-z0-9.-]{1,63}$' AND "commerce_access"."provider_merchant_bindings"."provider" = 'dodo'
    AND "commerce_access"."provider_merchant_bindings"."generation" > 0 AND "commerce_access"."provider_merchant_bindings"."evidence_class" IN ('fixture', 'dodo_test')
    AND "commerce_access"."provider_merchant_bindings"."api_credential_ref" ~ '^[a-z][a-z0-9.-]{0,63}$'
    AND "commerce_access"."provider_merchant_bindings"."webhook_secret_ref" ~ '^[a-z][a-z0-9.-]{0,63}$'
    AND "commerce_access"."provider_merchant_bindings"."provisioning_ref" ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
    AND ("commerce_access"."provider_merchant_bindings"."revoked_at" IS NULL OR isfinite("commerce_access"."provider_merchant_bindings"."revoked_at")))
);
--> statement-breakpoint
CREATE TABLE "commerce_access"."provider_verifier_logins" (
        "login_name" "name" PRIMARY KEY NOT NULL,
        "environment" "governance_environment" NOT NULL,
        "deployment_id" text NOT NULL,
        "evidence_class" text NOT NULL,
        "enabled" boolean DEFAULT false NOT NULL,
        CONSTRAINT "provider_verifier_login_scope" CHECK ("commerce_access"."provider_verifier_logins"."environment" IN ('test', 'development')
    AND "commerce_access"."provider_verifier_logins"."deployment_id" ~ '^[a-z0-9][a-z0-9.-]{1,63}$'
    AND "commerce_access"."provider_verifier_logins"."evidence_class" IN ('fixture', 'dodo_test'))
);
--> statement-breakpoint
CREATE TABLE "commerce_access"."provider_webhook_keysets" (
        "environment" "governance_environment" NOT NULL,
        "merchant_account_id" uuid NOT NULL,
        "generation" bigint NOT NULL,
        "current_slot_ref" text NOT NULL,
        "previous_slot_ref" text,
        "rotated_at" timestamp with time zone,
        "previous_revoked_at" timestamp with time zone,
        "current_revoked_at" timestamp with time zone,
        CONSTRAINT "provider_webhook_keysets_pkey" PRIMARY KEY("environment","merchant_account_id"),
        CONSTRAINT "provider_webhook_keyset_shape" CHECK ("commerce_access"."provider_webhook_keysets"."environment" IN ('test', 'development') AND "commerce_access"."provider_webhook_keysets"."generation" > 0
    AND "commerce_access"."provider_webhook_keysets"."current_slot_ref" ~ '^[a-z][a-z0-9.-]{0,63}$'
    AND (("commerce_access"."provider_webhook_keysets"."previous_slot_ref" IS NULL AND "commerce_access"."provider_webhook_keysets"."rotated_at" IS NULL AND "commerce_access"."provider_webhook_keysets"."previous_revoked_at" IS NULL)
      OR ("commerce_access"."provider_webhook_keysets"."previous_slot_ref" ~ '^[a-z][a-z0-9.-]{0,63}$'
        AND "commerce_access"."provider_webhook_keysets"."previous_slot_ref" <> "commerce_access"."provider_webhook_keysets"."current_slot_ref"
        AND "commerce_access"."provider_webhook_keysets"."rotated_at" IS NOT NULL AND isfinite("commerce_access"."provider_webhook_keysets"."rotated_at")))
    AND ("commerce_access"."provider_webhook_keysets"."current_revoked_at" IS NULL OR isfinite("commerce_access"."provider_webhook_keysets"."current_revoked_at"))
    AND ("commerce_access"."provider_webhook_keysets"."previous_revoked_at" IS NULL OR isfinite("commerce_access"."provider_webhook_keysets"."previous_revoked_at")))
);
--> statement-breakpoint
CREATE TABLE "commerce_access"."provider_webhook_slot_history" (
        "environment" "governance_environment" NOT NULL,
        "merchant_account_id" uuid NOT NULL,
        "slot_ref" text NOT NULL,
        "generation" bigint NOT NULL,
        "retired_at" timestamp with time zone NOT NULL,
        CONSTRAINT "provider_webhook_slot_history_pkey" PRIMARY KEY("environment","merchant_account_id","slot_ref"),
        CONSTRAINT "provider_webhook_slot_history_shape" CHECK ("commerce_access"."provider_webhook_slot_history"."environment" IN ('test', 'development')
    AND "commerce_access"."provider_webhook_slot_history"."slot_ref" ~ '^[a-z][a-z0-9.-]{0,63}$'
    AND "commerce_access"."provider_webhook_slot_history"."generation" > 0 AND isfinite("commerce_access"."provider_webhook_slot_history"."retired_at"))
);
--> statement-breakpoint
ALTER TABLE "commerce_access"."provider_webhook_slot_history" ADD CONSTRAINT "provider_webhook_slot_history_merchant_fk" FOREIGN KEY ("environment","merchant_account_id") REFERENCES "public"."payment_merchant_accounts"("environment","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commerce_access"."provider_dispute_versions" ADD CONSTRAINT "provider_dispute_merchant_fk" FOREIGN KEY ("environment","merchant_account_id") REFERENCES "public"."payment_merchant_accounts"("environment","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commerce_access"."provider_dispute_versions" ADD CONSTRAINT "provider_dispute_original_fk" FOREIGN KEY ("merchant_account_id","event_id") REFERENCES "public"."webhook_events"("merchant_account_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commerce_access"."provider_ingress_observations" ADD CONSTRAINT "provider_observation_merchant_fk" FOREIGN KEY ("environment","merchant_account_id") REFERENCES "public"."payment_merchant_accounts"("environment","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commerce_access"."provider_ingress_observations" ADD CONSTRAINT "provider_observation_original_event_fk" FOREIGN KEY ("merchant_account_id","original_event_id") REFERENCES "public"."webhook_events"("merchant_account_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commerce_access"."provider_ingress_observations" ADD CONSTRAINT "provider_observation_original_observation_fk" FOREIGN KEY ("merchant_account_id","original_observation_id") REFERENCES "commerce_access"."provider_ingress_observations"("merchant_account_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commerce_access"."provider_ingress_observations" ADD CONSTRAINT "provider_observation_dispute_event_fk" FOREIGN KEY ("merchant_account_id","canonical_dispute_event_id") REFERENCES "public"."webhook_events"("merchant_account_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commerce_access"."provider_merchant_bindings" ADD CONSTRAINT "provider_merchant_binding_merchant_fk" FOREIGN KEY ("environment","merchant_account_id") REFERENCES "public"."payment_merchant_accounts"("environment","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commerce_access"."provider_webhook_keysets" ADD CONSTRAINT "provider_webhook_keyset_merchant_fk" FOREIGN KEY ("environment","merchant_account_id") REFERENCES "public"."payment_merchant_accounts"("environment","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "provider_observation_original_key" ON "commerce_access"."provider_ingress_observations" USING btree ("merchant_account_id","provider_event_id") WHERE "commerce_access"."provider_ingress_observations"."original_event_id" IS NULL AND "commerce_access"."provider_ingress_observations"."original_observation_id" IS NULL;--> statement-breakpoint
CREATE INDEX "provider_observation_comparison_idx" ON "commerce_access"."provider_ingress_observations" USING btree ("environment","received_at","id");--> statement-breakpoint
DO $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('resume_provider_verifier role provisioning'));
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'resume_provider_verifier') THEN
    CREATE ROLE resume_provider_verifier NOLOGIN NOINHERIT;
  END IF;
END
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA commerce_access TO resume_provider_verifier;
--> statement-breakpoint
REVOKE ALL ON commerce_access.provider_verifier_logins, commerce_access.provider_webhook_keysets,
  commerce_access.provider_webhook_slot_history,
  commerce_access.provider_merchant_bindings, commerce_access.provider_ingress_observations,
  commerce_access.provider_dispute_versions FROM PUBLIC, resume_provider_verifier, resume_commerce_runtime,
  resume_governance_runtime, resume_governance_bootstrap, resume_governance_publish, resume_governance_authority,
  resume_identity_runtime, resume_privacy_runtime, resume_eligibility_runtime, resume_policy_runtime;
--> statement-breakpoint
CREATE TRIGGER provider_slot_history_immutable
  BEFORE UPDATE OR DELETE ON commerce_access.provider_webhook_slot_history
  FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER provider_slot_history_no_truncate BEFORE TRUNCATE ON commerce_access.provider_webhook_slot_history
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER provider_observations_immutable
  BEFORE UPDATE OR DELETE ON commerce_access.provider_ingress_observations
  FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER provider_observations_no_truncate BEFORE TRUNCATE ON commerce_access.provider_ingress_observations
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER provider_dispute_versions_immutable
  BEFORE UPDATE OR DELETE ON commerce_access.provider_dispute_versions
  FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER provider_dispute_versions_no_truncate BEFORE TRUNCATE ON commerce_access.provider_dispute_versions
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_guard_provisioning() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'Provider provisioning identity is retained' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.rotated_at > clock_timestamp() THEN
      RAISE EXCEPTION 'Provider rotation instant is in the future' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'provider_verifier_logins' THEN
    IF (OLD.login_name, OLD.environment, OLD.deployment_id, OLD.evidence_class)
      IS DISTINCT FROM (NEW.login_name, NEW.environment, NEW.deployment_id, NEW.evidence_class) THEN
      RAISE EXCEPTION 'Provider verifier scope is immutable' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'provider_merchant_bindings' THEN
    IF (OLD.environment, OLD.deployment_id, OLD.merchant_account_id)
      IS DISTINCT FROM (NEW.environment, NEW.deployment_id, NEW.merchant_account_id)
      OR NEW.generation < OLD.generation
      OR (NEW.generation = OLD.generation AND NOT (
        (to_jsonb(NEW) - 'revoked_at') = (to_jsonb(OLD) - 'revoked_at')
        AND (OLD.revoked_at IS NULL OR NEW.revoked_at <= OLD.revoked_at)
      ) IS TRUE) THEN
      RAISE EXCEPTION 'Provider binding change requires a new generation' USING ERRCODE = '23514';
    END IF;
  ELSE
    -- A retired slot reference never serves again for this merchant (P1-3): the
    -- lifetime history is consulted on every change, not only against the
    -- immediately previous generation, and it stays isolated per merchant.
    IF EXISTS (
      SELECT FROM commerce_access.provider_webhook_slot_history h
      WHERE h.environment = NEW.environment AND h.merchant_account_id = NEW.merchant_account_id
        AND h.slot_ref IN (NEW.current_slot_ref, NEW.previous_slot_ref)
    ) THEN
      RAISE EXCEPTION 'Provider keyset slot is retired for life' USING ERRCODE = '23514';
    END IF;
    INSERT INTO commerce_access.provider_webhook_slot_history
      (environment, merchant_account_id, slot_ref, generation, retired_at)
    SELECT OLD.environment, OLD.merchant_account_id, leaving.slot_ref, NEW.generation, clock_timestamp()
    FROM (VALUES (OLD.current_slot_ref), (OLD.previous_slot_ref)) AS leaving(slot_ref)
    WHERE leaving.slot_ref IS NOT NULL
      AND leaving.slot_ref IS DISTINCT FROM NEW.current_slot_ref
      AND leaving.slot_ref IS DISTINCT FROM NEW.previous_slot_ref
    ON CONFLICT ON CONSTRAINT provider_webhook_slot_history_pkey DO NOTHING;
    IF (OLD.environment, OLD.merchant_account_id) IS DISTINCT FROM (NEW.environment, NEW.merchant_account_id)
      OR NEW.generation <= OLD.generation
      OR (NEW.current_slot_ref = OLD.current_slot_ref AND NOT (
        (to_jsonb(NEW) - ARRAY['generation','previous_revoked_at','current_revoked_at']) =
          (to_jsonb(OLD) - ARRAY['generation','previous_revoked_at','current_revoked_at'])
        AND (OLD.previous_revoked_at IS NULL OR NEW.previous_revoked_at <= OLD.previous_revoked_at)
        AND (OLD.current_revoked_at IS NULL OR NEW.current_revoked_at <= OLD.current_revoked_at)
      ) IS TRUE)
      OR (NEW.current_slot_ref <> OLD.current_slot_ref AND
        (NEW.current_slot_ref IS NOT DISTINCT FROM OLD.previous_slot_ref
          OR NEW.current_revoked_at IS NOT NULL
          OR (NEW.previous_slot_ref IS NOT NULL AND NOT (
            NEW.previous_slot_ref = OLD.current_slot_ref AND OLD.current_revoked_at IS NULL
            AND NEW.rotated_at <= clock_timestamp()
            AND (OLD.rotated_at IS NULL OR NEW.rotated_at > OLD.rotated_at)
          ) IS TRUE)))
    THEN
      RAISE EXCEPTION 'Provider keyset change is not monotonic' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER provider_verifier_login_scope BEFORE UPDATE OR DELETE ON commerce_access.provider_verifier_logins
  FOR EACH ROW EXECUTE FUNCTION commerce_access.dodo_guard_provisioning();
--> statement-breakpoint
CREATE TRIGGER provider_merchant_binding_generation BEFORE UPDATE OR DELETE ON commerce_access.provider_merchant_bindings
  FOR EACH ROW EXECUTE FUNCTION commerce_access.dodo_guard_provisioning();
--> statement-breakpoint
CREATE TRIGGER provider_keyset_generation BEFORE INSERT OR UPDATE OR DELETE ON commerce_access.provider_webhook_keysets
  FOR EACH ROW EXECUTE FUNCTION commerce_access.dodo_guard_provisioning();
--> statement-breakpoint
CREATE TRIGGER provider_verifier_logins_no_truncate BEFORE TRUNCATE ON commerce_access.provider_verifier_logins
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.dodo_guard_provisioning();
--> statement-breakpoint
CREATE TRIGGER provider_bindings_no_truncate BEFORE TRUNCATE ON commerce_access.provider_merchant_bindings
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.dodo_guard_provisioning();
--> statement-breakpoint
CREATE TRIGGER provider_keysets_no_truncate BEFORE TRUNCATE ON commerce_access.provider_webhook_keysets
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.dodo_guard_provisioning();
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_scope()
RETURNS commerce_access.provider_verifier_logins
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.* FROM commerce_access.provider_verifier_logins s
  JOIN pg_roles login ON login.rolname = session_user AND login.rolname = s.login_name
  JOIN pg_roles verifier ON verifier.rolname = 'resume_provider_verifier'
  WHERE s.enabled AND s.environment IN ('test', 'development')
    AND login.rolcanlogin AND NOT (login.rolsuper OR login.rolcreaterole OR login.rolcreatedb
      OR login.rolreplication OR login.rolbypassrls)
    AND NOT (verifier.rolcanlogin OR verifier.rolinherit OR verifier.rolsuper OR verifier.rolcreaterole
      OR verifier.rolcreatedb OR verifier.rolreplication OR verifier.rolbypassrls)
    AND NOT EXISTS (SELECT FROM pg_auth_members g WHERE g.member = verifier.oid)
    AND EXISTS (SELECT FROM pg_auth_members g
      WHERE g.member = login.oid AND g.roleid = verifier.oid AND g.inherit_option AND NOT g.admin_option)
    AND NOT EXISTS (SELECT FROM pg_auth_members g WHERE g.member = login.oid AND g.roleid <> verifier.oid)
    AND commerce_access.is_authorized_deployment(s.environment, s.deployment_id)
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_binding(
  env public.governance_environment, deployment text, merchant_id uuid
) RETURNS commerce_access.provider_merchant_bindings
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT b.* FROM commerce_access.provider_merchant_bindings b
  JOIN public.payment_merchant_accounts m ON m.environment = b.environment AND m.id = b.merchant_account_id
  WHERE b.environment = $1 AND b.deployment_id = $2 AND b.merchant_account_id = $3
    AND b.environment IN ('test', 'development') AND b.revoked_at IS NULL
    AND m.state IN ('active', 'drain_only') AND m.provider = 'dodo' AND b.provider = m.provider
    AND (b.api_credential_ref, b.webhook_secret_ref) = (m.api_credential_ref, m.webhook_secret_ref)
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.has_provisioned_merchant_binding(
  bound_environment public.governance_environment, bound_deployment text, merchant_account_id uuid
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT (commerce_access.dodo_binding($1, $2, $3)).generation IS NOT NULL
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_route_approved(
  env public.governance_environment, deployment text, merchant_id uuid, route_id uuid
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.settlement_route_versions r
    JOIN public.release_approvals a ON a.environment = r.environment AND a.id = r.release_approval_id
    WHERE r.environment = $1 AND a.deployment_id = $2 AND r.merchant_account_id = $3
      AND ($4 IS NULL OR r.id = $4) AND a.purpose = 'commerce-route' AND a.target_evidence_digest = r.digest_sha256
  )
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_valid_operations(policy jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF jsonb_typeof(policy) IS DISTINCT FROM 'object' OR octet_length(policy::text) > 1024 THEN RETURN false; END IF;
  RETURN (SELECT count(*) = 11 FROM jsonb_object_keys(policy))
    AND NOT EXISTS (
      SELECT FROM (VALUES
        ('ingressSourcePerMinute',60),('ingressDeploymentPerMinute',120),('ingressConcurrent',4),
        ('ingressDeadlineMs',5000),('providerDeadlineMs',10000),('providerConnectMs',3000),
        ('providerAttemptMs',4000),('providerAttempts',2),('providerStartsPerSecond',10),
        ('providerStartsPerMinute',60),('providerConcurrent',2)
      ) AS limits(key, ceiling)
      WHERE NOT (CASE WHEN jsonb_typeof(policy->limits.key) = 'number'
        AND policy->>limits.key ~ '^[1-9][0-9]{0,4}$' THEN (policy->>limits.key)::int <= limits.ceiling
        ELSE false END)
    );
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_policy(env public.governance_environment)
RETURNS TABLE (publication_id uuid, schema_version integer, operations jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p.id, s.schema_version, s.settings->'commerce'->'providerOperations'
  FROM public.active_config_publications a
  JOIN public.config_publications p ON p.environment = a.environment AND p.id = a.publication_id
  JOIN public.settings_versions s ON s.environment = p.environment AND s.id = p.settings_id
  WHERE a.environment = $1 AND s.schema_version = 1
    AND commerce_access.dodo_valid_operations(s.settings->'commerce'->'providerOperations')
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_previous_cutoff(keyset commerce_access.provider_webhook_keysets)
RETURNS timestamptz LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN keyset.previous_slot_ref IS NOT NULL
    THEN least(keyset.rotated_at + interval '24 hours', keyset.previous_revoked_at) END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.read_dodo_verifier_candidates()
RETURNS TABLE (environment public.governance_environment, deployment_id text, merchant_account_id uuid,
  provider_merchant_ref text, api_credential_ref text, webhook_secret_ref text, key_generation bigint,
  current_slot_ref text, previous_slot_ref text, previous_valid_until timestamptz, binding_generation bigint,
  publication_id uuid, settings_schema_version integer, provider_operations jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH scoped AS MATERIALIZED (
    SELECT commerce_access.dodo_scope() AS scope
    WHERE current_setting('transaction_isolation') = 'read committed' AND pg_current_xact_id_if_assigned() IS NULL
  ),
  candidates AS MATERIALIZED (
    SELECT (s.scope).environment AS environment, (s.scope).deployment_id AS deployment_id,
      (s.scope).evidence_class AS evidence_class, m.id, m.provider_merchant_ref, m.api_credential_ref, m.webhook_secret_ref
    FROM scoped s JOIN public.payment_merchant_accounts m ON m.environment = (s.scope).environment
    WHERE m.provider = 'dodo' AND m.state IN ('active','drain_only')
      AND commerce_access.dodo_route_approved(m.environment, (s.scope).deployment_id, m.id, NULL)
    ORDER BY m.id LIMIT 9
  ), bound AS MATERIALIZED (
    SELECT c.environment, c.deployment_id, c.id, c.provider_merchant_ref, c.api_credential_ref, c.webhook_secret_ref,
      k.generation AS key_generation, k.current_slot_ref,
      CASE WHEN cutoff > statement_timestamp() THEN k.previous_slot_ref END AS old_slot,
      CASE WHEN cutoff > statement_timestamp() THEN cutoff END AS old_cutoff,
      b.generation AS binding_generation, p.*
    FROM candidates c
    LEFT JOIN LATERAL commerce_access.dodo_binding(c.environment, c.deployment_id, c.id) b
      ON b.evidence_class = c.evidence_class
    LEFT JOIN commerce_access.provider_webhook_keysets k ON k.environment = c.environment AND k.merchant_account_id = c.id
      AND k.current_revoked_at IS NULL
    LEFT JOIN LATERAL (SELECT commerce_access.dodo_previous_cutoff(k) AS cutoff) expiry ON true
    LEFT JOIN LATERAL commerce_access.dodo_policy(c.environment) p ON true
  )
  SELECT * FROM bound
  WHERE (SELECT count(*) FROM bound) BETWEEN 1 AND 8
    AND NOT EXISTS (SELECT FROM bound x
      WHERE x.key_generation IS NULL OR x.binding_generation IS NULL OR x.publication_id IS NULL)
  ORDER BY id
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.read_dodo_invocation_target(target_kind text, local_id uuid)
RETURNS TABLE (kind text, merchant_account_id uuid, provider_checkout_ref text, provider_transaction_ref text,
  checkout_request_id uuid, route_version_id uuid, catalog_price_id uuid, amount_minor bigint, currency char(3),
  provider_product_ref text, quote_expires_at_utc text, dispatch_updated_at_utc text, binding_generation bigint,
  publication_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  -- A restricted verifier can see its own staged rows. Only a fresh read-only
  -- phase may return a target or bind a later external operation.
  WITH scope AS MATERIALIZED (
    SELECT s.* FROM commerce_access.dodo_scope() AS s WHERE s.enabled
      AND current_setting('transaction_isolation') = 'read committed' AND pg_current_xact_id_if_assigned() IS NULL
      AND EXISTS (SELECT FROM commerce_access.dodo_policy(s.environment))
  ),
  target AS (
    SELECT e.merchant_account_id, e.provider_transaction_ref AS transaction_ref
    FROM public.webhook_events e WHERE $1 = 'reconcile_receipt' AND e.id = $2
    UNION ALL
    SELECT o.merchant_account_id, o.transaction_ref
    FROM commerce_access.provider_ingress_observations o WHERE $1 = 'reconcile_observation' AND o.id = $2
  )
  SELECT $1, t.merchant_account_id, NULL::text, t.transaction_ref, NULL::uuid, NULL::uuid, NULL::uuid,
    NULL::bigint, NULL::char(3), NULL::text, NULL::text, NULL::text, NULL::bigint, NULL::uuid
  FROM scope s CROSS JOIN target t
  JOIN LATERAL commerce_access.dodo_binding(s.environment, s.deployment_id, t.merchant_account_id) b
    ON b.evidence_class = s.evidence_class
  WHERE octet_length(t.transaction_ref) BETWEEN 1 AND 256
    AND commerce_access.dodo_route_approved(s.environment, s.deployment_id, t.merchant_account_id, NULL)
  UNION ALL
  SELECT $1, c.merchant_account_id, c.provider_checkout_ref, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid,
    NULL::bigint, NULL::char(3), NULL::text, NULL::text, NULL::text, NULL::bigint, NULL::uuid
  FROM scope s CROSS JOIN public.checkouts c
  JOIN public.checkout_dispatch_state d ON d.checkout_id = c.id
  JOIN LATERAL commerce_access.dodo_binding(s.environment, s.deployment_id, c.merchant_account_id) b
    ON b.evidence_class = s.evidence_class
  WHERE $1 = 'reconcile_checkout' AND c.id = $2 AND c.state IN ('pending', 'requires_resolution')
    AND d.dispatch_state = 'dispatched' AND c.provider_checkout_ref = d.provider_checkout_ref
    AND octet_length(c.provider_checkout_ref) BETWEEN 1 AND 256
    AND commerce_access.dodo_route_approved(s.environment, s.deployment_id, c.merchant_account_id, c.route_version_id)
  UNION ALL
  SELECT $1, c.merchant_account_id, NULL::text, NULL::text, c.request_id, c.route_version_id, c.catalog_price_id,
    c.quoted_amount_minor, c.quoted_currency, price.provider_price_ref,
    to_char(c.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), b.generation, p.publication_id
  FROM scope s CROSS JOIN public.checkouts c
  JOIN public.checkout_dispatch_state d ON d.checkout_id = c.id
  JOIN public.catalog_prices price ON price.id = c.catalog_price_id AND price.catalog_version_id = c.catalog_id
    AND price.route_version_id = c.route_version_id AND price.amount_minor = c.quoted_amount_minor
    AND price.currency = c.quoted_currency
  JOIN public.settlement_route_versions r ON r.environment = s.environment AND r.id = c.route_version_id
    AND r.merchant_account_id = c.merchant_account_id
  JOIN public.seller_profiles seller ON seller.environment = r.environment AND seller.id = r.seller_id
  JOIN public.payment_merchant_accounts m ON m.environment = r.environment AND m.id = c.merchant_account_id
  JOIN LATERAL commerce_access.dodo_binding(s.environment, s.deployment_id, m.id) b
    ON b.evidence_class = s.evidence_class
  CROSS JOIN LATERAL commerce_access.dodo_policy(s.environment) p
  JOIN public.config_publications publication ON publication.environment = s.environment AND publication.id = p.publication_id
  JOIN public.settings_versions settings ON settings.environment = publication.environment AND settings.id = publication.settings_id
  WHERE $1 IN ('checkout_prepare','checkout_create') AND c.id = $2 AND c.state = 'pending'
    AND c.expires_at > statement_timestamp() AND m.state = 'active' AND seller.state = 'active'
    AND c.provider_checkout_ref IS NULL AND d.provider_checkout_ref IS NULL
    AND d.dispatch_state = CASE $1 WHEN 'checkout_prepare' THEN 'not_dispatched' ELSE 'dispatch_started_uncertain' END
    AND commerce_access.dodo_route_approved(s.environment, s.deployment_id, c.merchant_account_id, c.route_version_id)
    AND EXISTS (
      SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(settings.settings->'commerce'->'routes') = 'array'
        THEN settings.settings->'commerce'->'routes' ELSE '[]'::jsonb END) AS route(value)
      JOIN public.identity_qualifications qualification ON qualification.environment = s.environment
        AND qualification.deployment_id = s.deployment_id AND qualification.id = route.value->>'qualification'
      WHERE (route.value - 'qualification') = jsonb_build_object(
          'routeKey', r.route_key, 'sellerProfileId', seller.id, 'merchantAccountId', m.id,
          'routeVersionId', r.id, 'provider', m.provider, 'supportedMarkets', r.supported_markets,
          'chargeCurrency', r.charge_currency, 'remittanceCurrency', r.remittance_currency,
          'bankCreditCurrency', r.bank_credit_currency,
          'sellerOfRecord', jsonb_build_object('reference', r.seller_disclosure_ref, 'label', r.seller_disclosure_label))
        AND commerce_access.is_route_qualified(s.environment, route.value, qualification.evidence,
          floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint, r.digest_sha256) IS TRUE
    )
    AND EXISTS (
      SELECT FROM public.accounts founder
      JOIN public.auth_identities identity ON identity.account_id = founder.id AND identity.revoked_at IS NULL
      JOIN public.privileged_role_assignments assignment ON assignment.account_id = founder.id
        AND assignment.environment = s.environment AND assignment.role_kind = 'founder' AND assignment.revoked_at IS NULL
      WHERE founder.id = seller.founder_account_id AND founder.state = 'active' AND founder.deleted_at IS NULL
    )
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_keys(body jsonb, required text[], optional text[] DEFAULT '{}')
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF jsonb_typeof(body) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  RETURN body ?& required AND NOT EXISTS (SELECT FROM jsonb_object_keys(body) AS keys(key)
    WHERE keys.key <> ALL(required) AND keys.key <> ALL(optional));
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_text(value jsonb, bound integer DEFAULT 256)
RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT (jsonb_typeof(value) = 'string' AND octet_length(value #>> '{}') BETWEEN 1 AND bound
    AND (value #>> '{}') !~ '[[:cntrl:]]') IS TRUE
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_utc(value jsonb)
RETURNS timestamptz LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE stamp timestamptz;
BEGIN
  IF (jsonb_typeof(value) = 'string' AND value #>> '{}' ~
      '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{6}Z$') IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  stamp := (value #>> '{}')::timestamptz;
  IF to_char(stamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') <> value #>> '{}' THEN RETURN NULL; END IF;
  RETURN stamp;
EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_minor(value jsonb)
RETURNS bigint LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(value) = 'string' AND value #>> '{}' ~ '^(0|[1-9][0-9]{0,18})$'
    THEN CASE WHEN (value #>> '{}')::numeric <= 9223372036854775807 THEN (value #>> '{}')::bigint END END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_currency(value jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT (jsonb_typeof(value) = 'string' AND value #>> '{}' ~ '^[A-Z]{3}$') IS TRUE
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_observed_facts(provider_type text, reason text, facts jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF octet_length(facts::text) > 1024 THEN RETURN false; END IF;
  IF facts ? 'currency' AND NOT commerce_access.dodo_currency(facts->'currency')
    OR facts ? 'total_minor' AND commerce_access.dodo_minor(facts->'total_minor') IS NULL
    OR facts ? 'reported_amount_minor' AND commerce_access.dodo_minor(facts->'reported_amount_minor') IS NULL
    OR facts ? 'case_ref' AND NOT commerce_access.dodo_text(facts->'case_ref')
    OR facts ? 'status' AND (commerce_access.dodo_text(facts->'status', 64)
      AND facts->>'status' ~ '^[a-z][a-z0-9_.-]{0,63}$') IS NOT TRUE
    OR facts ? 'stage' AND (facts->>'stage' IN ('pre_dispute','dispute','pre_arbitration')) IS NOT TRUE THEN
    RETURN false;
  END IF;
  -- Closed (provider_type, reason, status) combinations: the observation ledger
  -- persists only states the mapper can actually produce. A status that
  -- contradicts the provider type is rejected before any evidence is stored,
  -- and each combination permits only its own fields. An unverified dispute
  -- retains the reported stage and a verified case reference when present.
  RETURN CASE reason
    WHEN 'unsupported_tax' THEN provider_type = 'payment.succeeded'
      AND NOT facts ? 'status'
      AND commerce_access.dodo_keys(facts, ARRAY['tax_evidence'], ARRAY['total_minor','currency'])
      AND (facts->>'tax_evidence' IN ('missing','ambiguous','inconsistent')) IS TRUE
    WHEN 'refund_total_unverified' THEN provider_type = 'refund.succeeded'
      AND commerce_access.dodo_keys(facts, ARRAY['case_ref','status'], ARRAY['reported_amount_minor','currency'])
      AND facts->>'status' = 'succeeded'
    WHEN 'dispute_outcome_unverified' THEN starts_with(provider_type, 'dispute.')
      AND commerce_access.dodo_keys(facts, ARRAY['status','stage'], ARRAY['case_ref','reported_amount_minor','currency'])
      AND facts->>'status' = replace(provider_type, '.', '_')
    WHEN 'provider_version_unverified' THEN commerce_access.dodo_keys(facts,
      CASE WHEN starts_with(provider_type, 'dispute.') THEN ARRAY['status','stage']
        WHEN provider_type IN ('payment.succeeded', 'refund.succeeded') THEN ARRAY['status'] END,
      CASE WHEN starts_with(provider_type, 'dispute.') THEN ARRAY['case_ref','reported_amount_minor','currency']
        ELSE ARRAY['reported_amount_minor','currency'] END)
      AND facts->>'status' = CASE WHEN starts_with(provider_type, 'dispute.') THEN replace(provider_type, '.', '_')
        WHEN provider_type IN ('payment.succeeded', 'refund.succeeded') THEN 'succeeded' ELSE NULL END
    ELSE false
  END;
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_ready_fields(provider_type text, kind text, facts jsonb, version jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE amount_key text;
DECLARE amount bigint;
DECLARE amount_keys text[];
BEGIN
  IF (kind = CASE provider_type
      WHEN 'payment.succeeded' THEN 'payment.captured'
      WHEN 'refund.succeeded' THEN 'payment.refunded'
      WHEN 'dispute.opened' THEN 'dispute.opened'
      WHEN 'dispute.won' THEN 'dispute.won'
      WHEN 'dispute.lost' THEN 'dispute.lost'
    END) IS NOT TRUE OR jsonb_typeof(facts) IS DISTINCT FROM 'object'
    OR octet_length(facts::text) > 1024
    OR commerce_access.dodo_utc(version) IS NULL OR facts->'provider_updated_at' IS DISTINCT FROM version THEN
    RETURN NULL;
  END IF;
  amount_keys := CASE kind WHEN 'payment.captured' THEN ARRAY['subtotal_minor','tax_minor','total_minor']
    WHEN 'payment.refunded' THEN ARRAY['refund_amount_minor'] ELSE '{}'::text[] END;
  FOREACH amount_key IN ARRAY amount_keys LOOP
    amount := commerce_access.dodo_minor(facts->amount_key);
    IF amount IS NULL THEN RETURN NULL; END IF;
    facts := jsonb_set(facts, ARRAY[amount_key], to_jsonb(amount));
  END LOOP;
  IF kind = 'payment.captured' AND NOT (
    commerce_access.dodo_text(facts->'provider_checkout_ref') AND
    (facts->>'tax_treatment' = 'zero_tax' AND facts->'tax_minor' = '0'::jsonb
      OR facts->>'tax_treatment' = 'unqualified')
    AND (facts->>'subtotal_minor')::numeric + (facts->>'tax_minor')::numeric = (facts->>'total_minor')::numeric
  ) IS TRUE THEN RETURN NULL; END IF;
  RETURN commerce_access.billing_fields(kind, facts);
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_dispute_proof_valid(kind text, proof jsonb, case_ref text)
RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT (commerce_access.dodo_keys(proof, ARRAY['case_ref','stage','outcome','total_minor','currency'],
      ARRAY['disputed_amount_minor','disputed_currency'])
    AND proof->>'case_ref' = case_ref AND commerce_access.dodo_text(proof->'case_ref')
    AND proof->>'stage' IN ('pre_dispute','dispute','pre_arbitration')
    AND proof->>'outcome' = substring(kind FROM 9)
    AND commerce_access.dodo_minor(proof->'total_minor') > 0 AND commerce_access.dodo_currency(proof->'currency')
    AND (proof ? 'disputed_amount_minor') = (proof ? 'disputed_currency')
    AND (NOT (proof ? 'disputed_amount_minor') OR (commerce_access.dodo_minor(proof->'disputed_amount_minor') IS NOT NULL
      AND commerce_access.dodo_currency(proof->'disputed_currency')))
    AND (kind <> 'dispute.lost' OR (proof->'disputed_amount_minor' = proof->'total_minor'
      AND proof->'disputed_currency' = proof->'currency'))) IS TRUE
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_webhook_live(evidence jsonb, k commerce_access.provider_webhook_keysets, now_at timestamptz)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT (k.generation::text = evidence->>'key_generation'
    AND abs(extract(epoch FROM (now_at - commerce_access.dodo_utc(evidence->'delivery_time')))) <= 300
    AND NOT EXISTS (SELECT FROM jsonb_array_elements_text(evidence->'matched_slot_refs') AS slot(ref)
      WHERE slot.ref IS DISTINCT FROM k.current_slot_ref AND slot.ref IS DISTINCT FROM k.previous_slot_ref)
    AND (k.current_revoked_at IS NULL AND evidence->'matched_slot_refs' ? k.current_slot_ref
      OR now_at < commerce_access.dodo_previous_cutoff(k) AND evidence->'matched_slot_refs' ? k.previous_slot_ref)) IS TRUE
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_reconciliation_binding(
  scope commerce_access.provider_verifier_logins, merchant_id uuid, evidence jsonb
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE evidence->>'lookup_kind'
    WHEN 'reconcile_checkout' THEN EXISTS (
      SELECT FROM public.checkouts c JOIN public.checkout_dispatch_state d ON d.checkout_id = c.id
      -- An independently verified fetch may commit after late ingress settled the
      -- purchase (a committed settlement resolves the checkout). Revalidate the
      -- immutable dispatch and the states the initial pending-only lookup can
      -- pass through, never present eligibility.
      WHERE c.merchant_account_id = merchant_id AND c.state IN ('pending', 'requires_resolution', 'resolved')
        AND c.provider_checkout_ref = evidence->>'lookup_ref' AND d.provider_checkout_ref = c.provider_checkout_ref
        AND d.dispatch_state = 'dispatched'
        AND commerce_access.dodo_route_approved(scope.environment, scope.deployment_id, merchant_id, c.route_version_id)
        -- Either side of the purchase binding may already exist after capture.
        -- An unrelated session cannot witness a transaction on another checkout.
        AND NOT EXISTS (SELECT FROM public.payments p WHERE p.merchant_account_id = merchant_id
          AND p.provider_transaction_ref = evidence->>'transaction_ref' AND p.checkout_id <> c.id)
        AND NOT EXISTS (SELECT FROM public.payments p WHERE p.checkout_id = c.id
          AND p.provider_transaction_ref IS DISTINCT FROM evidence->>'transaction_ref')
        AND (evidence->>'event_type' IS DISTINCT FROM 'payment.captured'
          OR evidence->'event_fields'->>'provider_checkout_ref' = c.provider_checkout_ref)
    )
    WHEN 'reconcile_receipt' THEN evidence->>'lookup_ref' = evidence->>'transaction_ref' AND EXISTS (
      SELECT FROM public.webhook_events e WHERE e.merchant_account_id = merchant_id
        AND e.provider_transaction_ref = evidence->>'lookup_ref'
    )
    WHEN 'reconcile_observation' THEN evidence->>'lookup_ref' = evidence->>'transaction_ref' AND EXISTS (
      SELECT FROM commerce_access.provider_ingress_observations o WHERE o.environment = scope.environment
        AND o.merchant_account_id = merchant_id AND o.transaction_ref = evidence->>'lookup_ref'
    )
    ELSE false END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.record_dodo_evidence(
  merchant_account_id uuid, expected_publication_id uuid, evidence jsonb
) RETURNS TABLE (outcome text, event_id uuid, conflict_id uuid, observation_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  scope commerce_access.provider_verifier_logins;
  keyset commerce_access.provider_webhook_keysets;
  binding commerce_access.provider_merchant_bindings;
  merchant public.payment_merchant_accounts;
  original_observation commerce_access.provider_ingress_observations;
  retained_variant commerce_access.provider_ingress_observations;
  reservation commerce_access.provider_dispute_versions;
  first_receipt uuid;
  linked_receipt uuid;
  linked_observation uuid;
  canonical_dispute uuid;
  version_text text;
  verified_at timestamptz;
  occurred timestamptz;
  evidence_id text;
  unqualified_id text;
  source_lock integer;
  identity_parts text[];
  proof_digest bytea;
  digest bytea;
  fields jsonb;
  facts jsonb;
  unqualified_facts jsonb;
  unqualified_reason text;
  checkout_adjustment boolean;
  original_total_minor bigint;
  original_currency char(3);
  provider_kind text;
  kind text;
  why text;
  case_id text;
  incoming_transaction_ref text;
  source text;
  disposition text;
  response record;
  required text[] := ARRAY['source','provider_type','business_ref','transaction_ref','occurred_at',
    'payload_digest','binding_generation','disposition'];
  optional text[] := '{}';
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' OR pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid, NULL::uuid; RETURN;
  END IF;
  scope := commerce_access.dodo_scope();
  IF scope.login_name IS NULL THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::uuid; RETURN;
  END IF;
  source := evidence->>'source';
  disposition := evidence->>'disposition';
  provider_kind := evidence->>'provider_type';
  incoming_transaction_ref := evidence->>'transaction_ref';
  occurred := commerce_access.dodo_utc(evidence->'occurred_at');
  kind := evidence->>'event_type';
  why := evidence->>'reason';
  IF source = 'webhook' THEN
    required := required || ARRAY['webhook_id','delivery_time','key_generation','matched_slot_refs'];
  ELSIF source = 'reconciliation' THEN
    required := required || ARRAY['lookup_kind','lookup_ref','api_credential_ref','observed_state'];
    optional := ARRAY['case_ref'];
  END IF;
  IF disposition = 'ready' THEN
    required := required || ARRAY['event_type','event_fields','verified_version'];
    IF kind IN ('dispute.opened','dispute.won','dispute.lost') THEN required := required || ARRAY['dispute_proof']; END IF;
  ELSIF disposition = 'observed' THEN
    required := required || ARRAY['reason','observed_facts'];
    IF source = 'reconciliation' THEN required := required || ARRAY['provider_fact_time']; END IF;
  END IF;

  IF $1 IS NULL OR $2 IS NULL OR octet_length(evidence::text) > 4096
    OR NOT commerce_access.dodo_keys(evidence, required, optional)
    OR (source IN ('webhook','reconciliation') AND disposition IN ('ready','observed')) IS NOT TRUE
    OR (provider_kind IN ('payment.succeeded','refund.succeeded','dispute.opened','dispute.won','dispute.lost',
      'dispute.accepted','dispute.expired','dispute.challenged','dispute.cancelled')) IS NOT TRUE
    OR NOT commerce_access.dodo_text(evidence->'transaction_ref')
    OR NOT commerce_access.dodo_text(evidence->'business_ref', 128)
    OR occurred IS NULL
    OR (jsonb_typeof(evidence->'payload_digest') = 'string' AND evidence->>'payload_digest' ~ '^[0-9a-f]{64}$') IS NOT TRUE
    OR (commerce_access.dodo_minor(evidence->'binding_generation') > 0) IS NOT TRUE THEN
    RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid, NULL::uuid; RETURN;
  END IF;
  digest := decode(evidence->>'payload_digest', 'hex');

  IF source = 'webhook' THEN
    IF NOT commerce_access.dodo_text(evidence->'webhook_id') OR commerce_access.dodo_utc(evidence->'delivery_time') IS NULL
      OR (commerce_access.dodo_minor(evidence->'key_generation') > 0) IS NOT TRUE
      OR jsonb_typeof(evidence->'matched_slot_refs') IS DISTINCT FROM 'array' THEN
      RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid, NULL::uuid; RETURN;
    END IF;
    IF jsonb_array_length(evidence->'matched_slot_refs') NOT BETWEEN 1 AND 2
      OR EXISTS (SELECT FROM jsonb_array_elements(evidence->'matched_slot_refs') AS slot(value)
        WHERE NOT commerce_access.dodo_text(slot.value, 64))
      OR (SELECT count(DISTINCT value) FROM jsonb_array_elements(evidence->'matched_slot_refs'))
        <> jsonb_array_length(evidence->'matched_slot_refs') THEN
      RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid, NULL::uuid; RETURN;
    END IF;
    evidence_id := 'dodo:w:' || encode(sha256(convert_to(evidence->>'webhook_id','UTF8')), 'hex');
  ELSE
    IF NOT commerce_access.dodo_text(evidence->'lookup_ref')
      OR NOT commerce_access.dodo_text(evidence->'api_credential_ref', 64)
      OR (evidence->>'lookup_kind' IN ('reconcile_checkout','reconcile_receipt','reconcile_observation')) IS NOT TRUE
      OR (commerce_access.dodo_text(evidence->'observed_state', 64)
        AND evidence->>'observed_state' ~ '^[a-z][a-z0-9_.-]{0,63}$') IS NOT TRUE
      OR (evidence ? 'case_ref' AND NOT commerce_access.dodo_text(evidence->'case_ref')) THEN
      RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid, NULL::uuid; RETURN;
    END IF;
  END IF;
  IF disposition = 'ready' THEN
    fields := commerce_access.dodo_ready_fields(provider_kind, kind, evidence->'event_fields', evidence->'verified_version');
    verified_at := commerce_access.dodo_utc(evidence->'verified_version');
    version_text := evidence->>'verified_version';
    case_id := fields->>'case_ref';
    IF fields IS NULL OR (source = 'webhook' AND kind = 'payment.refunded')
      OR (source = 'reconciliation' AND (occurred <> verified_at
        OR evidence->>'case_ref' IS DISTINCT FROM case_id
        OR evidence->>'observed_state' IS DISTINCT FROM CASE kind WHEN 'payment.captured' THEN 'succeeded'
          WHEN 'payment.refunded' THEN 'succeeded' ELSE substring(kind FROM 9) END))
      OR (starts_with(kind, 'dispute.')
        AND NOT commerce_access.dodo_dispute_proof_valid(kind, evidence->'dispute_proof', case_id)) THEN
      RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid, NULL::uuid; RETURN;
    END IF;
    identity_parts := ARRAY['ready',kind,$1::text,incoming_transaction_ref,coalesce(case_id,''),evidence->>'observed_state',version_text];
    IF starts_with(kind,'dispute.') THEN
      proof_digest := sha256(convert_to((evidence->'dispute_proof')::text,'UTF8'));
    END IF;
    checkout_adjustment := source = 'reconciliation' AND evidence->>'lookup_kind' = 'reconcile_checkout'
      AND kind <> 'payment.captured';
    IF kind = 'dispute.lost' OR checkout_adjustment THEN
      IF kind = 'payment.refunded' THEN
        unqualified_reason := 'refund_total_unverified';
        -- A cumulative total without the original purchase is not an individual refund fact.
        unqualified_facts := jsonb_build_object('case_ref', case_id, 'status', 'succeeded',
          'currency', fields->>'currency');
      ELSE
        unqualified_reason := 'dispute_outcome_unverified';
        unqualified_facts := jsonb_strip_nulls(jsonb_build_object(
          'case_ref', case_id, 'status', replace(provider_kind,'.','_'), 'stage', evidence->'dispute_proof'->>'stage',
          'reported_amount_minor', evidence->'dispute_proof'->>'disputed_amount_minor',
          'currency', evidence->'dispute_proof'->>'disputed_currency'));
      END IF;
      IF commerce_access.dodo_observed_facts(provider_kind, unqualified_reason, unqualified_facts) IS NOT TRUE THEN
        RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid, NULL::uuid; RETURN;
      END IF;
      IF source = 'reconciliation' THEN
        unqualified_id := 'dodo:r:' || encode(sha256(convert_to(array_to_json(ARRAY[
          'observed',provider_kind,$1::text,incoming_transaction_ref,case_id,
          unqualified_reason,version_text,evidence->>'payload_digest'
        ])::text,'UTF8')), 'hex');
      END IF;
    END IF;
  ELSE
    facts := evidence->'observed_facts';
    -- A reconciliation observation reports the provider's own state through
    -- observed_state: it must agree with the normalized facts of its provider
    -- type, so a contradictory state is rejected before any evidence is stored.
    IF NOT commerce_access.dodo_observed_facts(provider_kind, why, facts)
      OR (source = 'reconciliation' AND (commerce_access.dodo_utc(evidence->'provider_fact_time') IS NULL
        OR evidence->>'case_ref' IS DISTINCT FROM facts->>'case_ref'
        OR evidence->>'observed_state' IS DISTINCT FROM CASE WHEN starts_with(provider_kind, 'dispute.')
          THEN substring(provider_kind FROM 9) ELSE 'succeeded' END)) THEN
      RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid, NULL::uuid; RETURN;
    END IF;
    identity_parts := ARRAY['observed',provider_kind,$1::text,incoming_transaction_ref,coalesce(evidence->>'case_ref',''),
      why,evidence->>'provider_fact_time',evidence->>'payload_digest'];
  END IF;
  IF source = 'reconciliation' THEN
    evidence_id := 'dodo:r:' || encode(sha256(convert_to(array_to_json(identity_parts)::text,'UTF8')), 'hex');
  END IF;

  -- Authority locks remain held through the outcome. Do not take #2 or the
  -- publication lock here. Each check after a wait uses READ COMMITTED.
  PERFORM 1 FROM commerce_access.provider_verifier_logins s
    WHERE s.login_name = scope.login_name AND s.enabled FOR SHARE;
  PERFORM approval.request_id FROM public.config_bootstrap_approvals approval
    JOIN public.config_publications initial ON initial.environment = approval.environment
      AND initial.audit_id = approval.consumed_audit_id AND initial.version = 1
    JOIN public.operator_actions audit ON audit.environment = initial.environment AND audit.id = initial.audit_id
    WHERE approval.environment = scope.environment AND approval.deployment_id = scope.deployment_id
      AND approval.revoked_at IS NULL AND audit.action_kind = 'bootstrap'
    ORDER BY approval.request_id FOR SHARE OF approval;
  IF commerce_access.dodo_scope() IS DISTINCT FROM scope THEN
    RETURN QUERY SELECT 'binding_changed'::text, NULL::uuid, NULL::uuid, NULL::uuid; RETURN;
  END IF;
  SELECT m.* INTO merchant FROM public.payment_merchant_accounts m
    WHERE m.environment = scope.environment AND m.id = $1 AND m.provider = 'dodo'
      AND m.state IN ('active','drain_only') FOR SHARE;
  IF NOT FOUND OR merchant.provider_merchant_ref <> evidence->>'business_ref'
    OR NOT commerce_access.dodo_route_approved(scope.environment, scope.deployment_id, $1, NULL) THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::uuid; RETURN;
  END IF;
  SELECT k.* INTO keyset FROM commerce_access.provider_webhook_keysets k
    WHERE k.environment = scope.environment AND k.merchant_account_id = $1 FOR SHARE;
  PERFORM 1 FROM commerce_access.provider_merchant_bindings b WHERE
    b.environment = scope.environment AND b.deployment_id = scope.deployment_id AND b.merchant_account_id = $1 FOR SHARE;
  binding := commerce_access.dodo_binding(scope.environment, scope.deployment_id, $1);
  IF binding.evidence_class IS DISTINCT FROM scope.evidence_class
    OR binding.generation::text IS DISTINCT FROM evidence->>'binding_generation'
    OR NOT EXISTS (SELECT FROM commerce_access.dodo_policy(scope.environment) policy WHERE policy.publication_id = $2)
    OR (source = 'webhook' AND NOT commerce_access.dodo_webhook_live(evidence, keyset, clock_timestamp()))
    OR (source = 'reconciliation' AND (binding.api_credential_ref IS DISTINCT FROM evidence->>'api_credential_ref'
      OR commerce_access.dodo_reconciliation_binding(scope, $1, evidence) IS NOT TRUE)) THEN
    RETURN QUERY SELECT 'binding_changed'::text, NULL::uuid, NULL::uuid, NULL::uuid; RETURN;
  END IF;

  -- Lock both possible source identities before the case/version lock. Sorting
  -- the actual keys also gives a consistent order if unrelated hashes collide.
  FOR source_lock IN
    SELECT DISTINCT hashtext($1::text || ':' || identity.id)
    FROM (VALUES (evidence_id), (unqualified_id)) identity(id)
    WHERE identity.id IS NOT NULL ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(7817, source_lock);
  END LOOP;
  -- Reconcile a fresh candidate against the committed purchase before looking
  -- up receipts. A non-applicable candidate must resolve in the observation
  -- ledger even when another candidate already recorded the ready identity.
  -- This read takes no #2 lock. Established purchase pins are immutable.
  IF unqualified_reason IS NOT NULL THEN
    SELECT p.total_minor, p.currency INTO original_total_minor, original_currency
      FROM public.payments p
      CROSS JOIN LATERAL commerce_access.billing_original_capture(scope.environment, p) original
      WHERE p.merchant_account_id = $1 AND p.provider_transaction_ref = incoming_transaction_ref
        AND original.id IS NOT NULL;
    IF (checkout_adjustment AND original_total_minor IS NULL)
      OR (kind = 'dispute.lost' AND (
        evidence->'dispute_proof'->>'total_minor' IS DISTINCT FROM original_total_minor::text
        OR evidence->'dispute_proof'->>'currency' IS DISTINCT FROM original_currency::text)) THEN
      disposition := 'observed';
      why := unqualified_reason;
      facts := unqualified_facts;
      evidence_id := coalesce(unqualified_id, evidence_id);
    END IF;
  END IF;
  -- An exact retained signed variant keeps its immutable source identity and
  -- disposition across later economic qualification changes. Resolve it under
  -- the source lock before a changed qualification can append another
  -- observation or billing conflict.
  SELECT o.* INTO retained_variant FROM commerce_access.provider_ingress_observations o
    WHERE o.environment = scope.environment AND o.merchant_account_id = $1
      AND o.provider_event_id = evidence_id
      AND o.reason = 'identity_conflict'
      AND (o.original_event_id IS NOT NULL OR o.original_observation_id IS NOT NULL)
      AND o.source = evidence->>'source' AND o.provider_type = provider_kind
      AND o.transaction_ref = incoming_transaction_ref AND o.occurred_at = occurred
      AND o.provider_version IS NOT DISTINCT FROM verified_at AND o.payload_digest = digest
    ORDER BY o.received_at, o.id
    LIMIT 1;
  SELECT e.id INTO first_receipt FROM public.webhook_events e WHERE e.merchant_account_id = $1 AND e.provider_event_id = evidence_id;
  SELECT o.* INTO original_observation FROM commerce_access.provider_ingress_observations o
    WHERE o.merchant_account_id = $1 AND o.provider_event_id = evidence_id
      AND o.original_event_id IS NULL AND o.original_observation_id IS NULL;

  -- Only this subtransaction handles the known late authorization denial.
  -- Any infrastructure error escapes and rolls back the caller's whole transaction.
  BEGIN
    IF retained_variant.id IS NOT NULL THEN
      outcome := 'evidence_only';
      observation_id := retained_variant.id;
    ELSIF first_receipt IS NOT NULL AND disposition = 'ready' THEN
      SELECT * INTO STRICT response FROM commerce_access.record_verified_event(
        scope.environment, $1, evidence_id, kind, incoming_transaction_ref, occurred, digest, fields);
      outcome := response.outcome;
      event_id := first_receipt;
      conflict_id := response.conflict_id;
    ELSIF original_observation.id IS NOT NULL AND
      (original_observation.provider_type, original_observation.transaction_ref,
        original_observation.occurred_at, original_observation.payload_digest)
      IS NOT DISTINCT FROM (provider_kind, incoming_transaction_ref, occurred, digest)
      AND (
        (disposition = 'observed' AND original_observation.reason = why AND original_observation.observed_facts = facts)
        OR (disposition = 'ready' AND original_observation.reason IN ('equivalent_dispute_version','dispute_version_conflict')
          AND original_observation.observed_facts->>'evidence_fingerprint' = encode(
            sha256(convert_to(jsonb_build_array(kind, fields, encode(proof_digest,'hex'))::text,'UTF8')),'hex'))
        OR (disposition = 'ready' AND kind = 'dispute.lost'
          AND original_observation.reason = 'dispute_outcome_unverified'
          AND original_observation.observed_facts = unqualified_facts)
      ) THEN
      outcome := 'evidence_only';
      observation_id := original_observation.id;
    ELSE
      IF first_receipt IS NOT NULL OR original_observation.id IS NOT NULL THEN
        linked_receipt := first_receipt;
        linked_observation := original_observation.id;
        facts := jsonb_build_object('variant_disposition',disposition,'variant_reason',why,'variant_event_type',kind)
          || CASE WHEN facts IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('reported',facts) END;
        why := 'identity_conflict';
      ELSIF disposition = 'ready' AND starts_with(kind,'dispute.') THEN
        PERFORM pg_advisory_xact_lock(7818, hashtext(array_to_json(ARRAY[scope.environment::text,
          $1::text,incoming_transaction_ref,case_id,version_text])::text));
        SELECT v.* INTO reservation FROM commerce_access.provider_dispute_versions v
          WHERE (v.environment, v.merchant_account_id, v.transaction_ref, v.case_ref, v.verified_version)
            = (scope.environment,$1,incoming_transaction_ref,case_id,verified_at);
        canonical_dispute := reservation.event_id;
        IF canonical_dispute IS NULL THEN
          SELECT e.id INTO canonical_dispute FROM public.webhook_events e
            JOIN public.billing_event_facts f ON f.webhook_event_id = e.id
          WHERE e.merchant_account_id = $1 AND e.provider_transaction_ref = incoming_transaction_ref
            AND e.event_type IN ('dispute.opened','dispute.won','dispute.lost')
            AND f.event_fields->>'case_ref' = case_id AND f.event_fields->>'provider_updated_at' = version_text
          ORDER BY e.received_at, e.id LIMIT 1;
        END IF;
        IF canonical_dispute IS NOT NULL THEN
          why := CASE WHEN (reservation.event_type,reservation.facts,reservation.proof_digest)
            = (kind,fields,proof_digest) THEN 'equivalent_dispute_version' ELSE 'dispute_version_conflict' END;
          facts := jsonb_build_object('case_ref', case_id, 'evidence_fingerprint', encode(
            sha256(convert_to(jsonb_build_array(kind,fields,encode(proof_digest,'hex'))::text,'UTF8')),'hex'));
        END IF;
      END IF;
      IF why IS NULL THEN
        SELECT * INTO STRICT response FROM commerce_access.record_verified_event(
          scope.environment, $1, evidence_id, kind, incoming_transaction_ref, occurred, digest, fields);
        outcome := response.outcome;
        event_id := response.event_id;
        IF outcome <> 'recorded' THEN
          RAISE EXCEPTION 'Unexpected original receipt outcome' USING ERRCODE = '55000';
        END IF;
        IF proof_digest IS NOT NULL THEN
          INSERT INTO commerce_access.provider_dispute_versions VALUES
            (scope.environment,$1,incoming_transaction_ref,case_id,verified_at,kind,fields,proof_digest,event_id);
        END IF;
      ELSE
        INSERT INTO commerce_access.provider_ingress_observations AS o
          (environment,merchant_account_id,provider_event_id,source,provider_type,transaction_ref,occurred_at,provider_version,
           payload_digest,reason,observed_facts,original_event_id,original_observation_id,canonical_dispute_event_id,received_at)
        VALUES (scope.environment,$1,evidence_id,source,provider_kind,incoming_transaction_ref,occurred,verified_at,digest,why,facts,
          linked_receipt,linked_observation,canonical_dispute,clock_timestamp())
        ON CONFLICT ON CONSTRAINT provider_observation_variant_key DO NOTHING RETURNING o.id INTO observation_id;
        IF NOT FOUND THEN
          SELECT o.id INTO STRICT observation_id FROM commerce_access.provider_ingress_observations o
          WHERE (o.merchant_account_id,o.provider_event_id,o.provider_type,o.transaction_ref,o.occurred_at,
            o.provider_version,o.payload_digest,o.reason,o.observed_facts,o.original_event_id,
            o.original_observation_id,o.canonical_dispute_event_id) IS NOT DISTINCT FROM
            ($1,evidence_id,provider_kind,incoming_transaction_ref,occurred,verified_at,digest,why,facts,
              linked_receipt,linked_observation,canonical_dispute);
        END IF;
        outcome := 'evidence_only';
      END IF;
    END IF;
    IF commerce_access.dodo_scope() IS DISTINCT FROM scope
      OR NOT EXISTS (SELECT FROM commerce_access.dodo_policy(scope.environment) policy WHERE policy.publication_id = $2)
      OR (source = 'webhook' AND NOT commerce_access.dodo_webhook_live(evidence, keyset, clock_timestamp()))
      OR (source = 'reconciliation' AND commerce_access.dodo_reconciliation_binding(scope, $1, evidence) IS NOT TRUE) THEN
      RAISE EXCEPTION 'Provider evidence authority changed' USING ERRCODE = 'RD001';
    END IF;
  EXCEPTION WHEN SQLSTATE 'RD001' THEN
    outcome := 'binding_changed'; event_id := NULL; conflict_id := NULL; observation_id := NULL;
  END;
  RETURN NEXT;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_access.assert_registry_route(
  bound_environment public.governance_environment, bound_deployment text, route jsonb, evidence jsonb
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE merchant_id uuid;
DECLARE provider_name text;
DECLARE approval_digest text;
BEGIN
  SELECT m.id, m.provider, a.target_evidence_digest INTO merchant_id, provider_name, approval_digest
    FROM public.settlement_route_versions v
    JOIN public.payment_merchant_accounts m ON m.environment = v.environment AND m.id = v.merchant_account_id
    JOIN public.seller_profiles s ON s.environment = v.environment AND s.id = v.seller_id
    JOIN public.release_approvals a ON a.environment = v.environment AND a.id = v.release_approval_id
    WHERE v.environment = bound_environment AND v.id::text = route->>'routeVersionId'
      AND s.state = 'active' AND m.state = 'active'
      AND EXISTS (
        SELECT 1 FROM public.accounts supplier
        JOIN public.auth_identities identity ON identity.account_id = supplier.id AND identity.revoked_at IS NULL
        JOIN public.privileged_role_assignments assignment ON assignment.account_id = supplier.id
          AND assignment.environment = v.environment AND assignment.role_kind = 'founder' AND assignment.revoked_at IS NULL
        WHERE supplier.id = s.founder_account_id AND supplier.state = 'active' AND supplier.deleted_at IS NULL
      )
      AND a.deployment_id = bound_deployment AND a.purpose = 'commerce-route'
      AND a.target_evidence_digest = v.digest_sha256
      AND a.target_evidence_digest = encode(sha256(convert_to(array_to_json(ARRAY[
        'commerce-route.1', v.environment::text, bound_deployment, v.id::text, v.route_key,
        v.version::text, s.id::text, s.founder_account_id::text, s.support_contact_ref,
        m.id::text, m.provider, m.provider_merchant_ref, m.api_credential_ref, m.webhook_secret_ref,
        v.seller_disclosure_ref, v.seller_disclosure_label,
        (SELECT string_agg(code, ',' ORDER BY position)
          FROM jsonb_array_elements_text(v.supported_markets) WITH ORDINALITY AS market(code, position)),
        v.charge_currency, v.remittance_currency, v.bank_credit_currency, v.settlement_account_ref, v.evidence_ref
      ])::text, 'UTF8')), 'hex')
      AND (route - 'qualification') = jsonb_build_object(
        'routeKey', v.route_key, 'sellerProfileId', v.seller_id, 'merchantAccountId', v.merchant_account_id,
        'routeVersionId', v.id, 'provider', m.provider, 'supportedMarkets', v.supported_markets,
        'chargeCurrency', v.charge_currency, 'remittanceCurrency', v.remittance_currency, 'bankCreditCurrency', v.bank_credit_currency,
        'sellerOfRecord', jsonb_build_object('reference', v.seller_disclosure_ref, 'label', v.seller_disclosure_label)
      )
      AND commerce_access.is_route_qualified(bound_environment, route, evidence,
        floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint, a.target_evidence_digest) IS TRUE
    FOR SHARE OF m, s;
  IF merchant_id IS NULL THEN RETURN false; END IF;
  IF provider_name <> 'dodo' THEN RETURN true; END IF;
  PERFORM 1 FROM commerce_access.provider_merchant_bindings b
    WHERE b.environment = bound_environment AND b.deployment_id = bound_deployment
      AND b.merchant_account_id = merchant_id FOR SHARE;
  RETURN commerce_access.has_provisioned_merchant_binding(bound_environment, bound_deployment, merchant_id)
    AND commerce_access.is_route_qualified(bound_environment, route, evidence,
      floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint, approval_digest) IS TRUE;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION governance_access.check_candidate_routes(
  env public.governance_environment, deployment text, settings jsonb
) RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE route jsonb;
DECLARE evidence jsonb;
BEGIN
  IF settings ? 'commerce' AND (jsonb_typeof(settings->'commerce'->'routes') IS DISTINCT FROM 'array'
      OR jsonb_array_length(settings->'commerce'->'routes') < 1) THEN
    RAISE EXCEPTION 'Route qualification unavailable' USING ERRCODE = '55000';
  END IF;
  IF (settings->'commerce') ? 'providerOperations' AND (
    env NOT IN ('test','development') OR (settings->'commerce'->>'schemaVersion') IS DISTINCT FROM '1'
    OR NOT commerce_access.dodo_valid_operations(settings->'commerce'->'providerOperations')
  ) THEN
    RAISE EXCEPTION 'Provider operation policy unavailable' USING ERRCODE = '55000';
  END IF;
  FOR route IN SELECT value FROM jsonb_array_elements(coalesce(settings->'commerce'->'routes', '[]'))
    ORDER BY (value->>'merchantAccountId')::uuid, (value->>'routeVersionId')::uuid LOOP
    IF route->>'sellerProfileId' IS DISTINCT FROM settings->'commerce'->>'activeSellerProfileId' THEN
      RAISE EXCEPTION 'Active seller does not bind the route set' USING ERRCODE = '42501';
    END IF;
    SELECT q.evidence INTO evidence FROM public.identity_qualifications q WHERE q.environment = env
      AND q.deployment_id = deployment AND q.id = route->>'qualification';
    IF commerce_access.assert_registry_route(env, deployment, route, evidence) IS NOT TRUE THEN
      RAISE EXCEPTION 'Route qualification unavailable' USING ERRCODE = '55000';
    END IF;
  END LOOP;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION governance_access.check_publication_sections(
  env public.governance_environment, deployment text, settings jsonb, sections text[]
) RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  legal_payload jsonb;
  privacy_evidence jsonb;
  now_ms bigint := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
BEGIN
  IF 'legal' = ANY(sections) AND settings ? 'legal' THEN
    legal_payload := policy_access.active_legal_snapshot(env, deployment);
    IF policy_access.is_legal_snapshot_valid(env, legal_payload->'snapshot', legal_payload->'legalQualification',
      legal_payload->'bundleSnapshot', now_ms) IS NOT TRUE THEN
      RAISE EXCEPTION 'Legal qualification unavailable' USING ERRCODE = '55000';
    END IF;
  END IF;
  IF 'eligibility' = ANY(sections) AND settings ? 'eligibility' AND EXISTS (
    SELECT FROM jsonb_array_elements(settings->'eligibility'->'markets') market
    LEFT JOIN public.identity_qualifications q ON q.environment = env AND q.deployment_id = deployment
      AND q.id = market.value->>'qualification'
    WHERE eligibility_access.is_market_qualified(env, market.value, jsonb_build_array(q.evidence), now_ms) IS NOT TRUE
  ) THEN
    RAISE EXCEPTION 'Eligibility qualification unavailable' USING ERRCODE = '55000';
  END IF;
  IF 'privacy' = ANY(sections) AND settings ? 'privacy' THEN
    SELECT evidence INTO privacy_evidence FROM public.identity_qualifications q
      WHERE q.environment = env AND q.deployment_id = deployment AND q.id = 'privacy-controls.1';
    IF privacy_evidence->>'id' IS DISTINCT FROM 'privacy-controls.1'
      OR privacy_evidence->>'kind' IS DISTINCT FROM 'privacy-controls'
      OR privacy_evidence->>'source' IS DISTINCT FROM 'local-publication'
      OR privacy_evidence->>'environment' IS DISTINCT FROM env::text
      OR privacy_evidence->>'status' IS DISTINCT FROM 'current'
      OR (privacy_evidence ? 'expiresAtMs' AND
        ((privacy_evidence->>'expiresAtMs')::bigint > now_ms) IS NOT TRUE) THEN
      RAISE EXCEPTION 'Privacy qualification unavailable' USING ERRCODE = '55000';
    END IF;
  END IF;
  -- A retained route remains subject to the same registry and binding checks.
  -- The writer already holds the predecessor/successor #6 and #7 lock union.
  -- Only the existing section checks above govern legal and eligibility changes.
  IF settings ? 'commerce' THEN
    PERFORM governance_access.check_candidate_routes(env, deployment, settings);
  END IF;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION governance_access.authorize_command(context jsonb, action text, request jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  env public.governance_environment := (context->>'environment')::public.governance_environment;
  actor uuid := (context->>'actorId')::uuid;
  target_account uuid := (request->>'accountId')::uuid;
  state jsonb;
  policy jsonb;
  permissions jsonb;
  role_name text;
  role jsonb;
  assignment public.privileged_role_assignments;
  is_founder boolean;
BEGIN
  IF action = 'governance.role.revoke' THEN
    -- Resolve the authoritative target only once the environment guard is held.
    PERFORM governance_access.command_login(context, 'resume_governance_authority');
    PERFORM pg_advisory_xact_lock(hashtextextended('resume-studio:configuration:' || env::text, 0));
    SELECT * INTO assignment FROM public.privileged_role_assignments a
      WHERE a.environment = env AND a.id = (request->>'assignmentId')::uuid;
    target_account := assignment.account_id;
  END IF;
  state := governance_access.command_authority(context, 'resume_governance_authority', ARRAY[target_account]);
  policy := state->'settings'->'governance';
  SELECT coalesce(jsonb_agg(p), '[]') INTO permissions FROM governance_access.account_permissions(env, policy, actor) p;
  SELECT EXISTS (SELECT FROM public.privileged_role_assignments a
      CROSS JOIN LATERAL jsonb_array_elements(policy->'roles') r
      WHERE a.environment = env AND a.account_id = actor AND a.revoked_at IS NULL AND a.role_kind = 'founder'
        AND r.value->>'id' = a.role_id AND r.value->>'kind' = 'founder') INTO is_founder;
  CASE action
    WHEN 'commerce.approve' THEN
      IF actor IS DISTINCT FROM (state->>'owner')::uuid
        OR NOT EXISTS (SELECT FROM governance_access.eligible_owner_roles(env, policy, actor, context->>'issuer')) THEN
        RAISE EXCEPTION 'Current owner required' USING ERRCODE = '42501';
      END IF;
      IF (request->>'expectedDesignation')::integer IS DISTINCT FROM (state->>'ownerVersion')::integer THEN
        RAISE EXCEPTION 'Owner designation changed' USING ERRCODE = '23505';
      END IF;
    WHEN 'governance.owner.transfer' THEN
      IF NOT is_founder OR NOT permissions @> '[{"action":"governance.owner.transfer"}]' THEN
        RAISE EXCEPTION 'Transfer denied' USING ERRCODE = '42501';
      END IF;
      IF NOT EXISTS (SELECT FROM governance_access.eligible_owner_roles(env, policy, target_account, context->>'issuer') r
        WHERE permissions @> jsonb_build_array(jsonb_build_object('action','governance.role.grant','role',r))) THEN
        RAISE EXCEPTION 'Target unavailable' USING ERRCODE = 'P0002';
      END IF;
    WHEN 'governance.role.grant' THEN
      role_name := request->>'roleId';
      IF target_account IS NOT DISTINCT FROM actor OR NOT permissions @>
        jsonb_build_array(jsonb_build_object('action',action,'role',role_name)) THEN
        RAISE EXCEPTION 'Grant denied' USING ERRCODE = '42501';
      END IF;
      SELECT value INTO role FROM jsonb_array_elements(policy->'roles') WHERE value->>'id' = role_name;
      IF role IS NULL OR NOT EXISTS (SELECT FROM public.accounts a JOIN public.auth_identities i ON i.account_id = a.id
        WHERE a.id = target_account AND a.state = 'active' AND a.deleted_at IS NULL AND i.provider = 'clerk'
          AND i.issuer = context->>'issuer' AND i.revoked_at IS NULL) THEN
        RAISE EXCEPTION 'Target unavailable' USING ERRCODE = 'P0002';
      END IF;
      IF EXISTS (SELECT FROM governance_access.role_permissions(policy, ARRAY[role_name]) permission
        WHERE NOT permissions @> jsonb_build_array(permission))
        OR (role->>'kind' = 'founder' AND (NOT is_founder OR governance_access.lock_founder_evidence(
          env, context->>'deployment', target_account) IS NULL)) THEN
        RAISE EXCEPTION 'Delegation denied' USING ERRCODE = '42501';
      END IF;
    WHEN 'governance.role.revoke' THEN
      IF NOT permissions @> '[{"action":"governance.role.revoke"}]' THEN
        RAISE EXCEPTION 'Revocation denied' USING ERRCODE = '42501';
      END IF;
      IF assignment.id IS NULL OR NOT permissions @>
        jsonb_build_array(jsonb_build_object('action',action,'role',assignment.role_id)) THEN
        RAISE EXCEPTION 'Assignment unavailable' USING ERRCODE = 'P0002';
      END IF;
    WHEN 'governance.policy.change' THEN
      IF NOT is_founder OR NOT permissions @> '[{"action":"governance.policy.change"}]' THEN
        RAISE EXCEPTION 'Policy activation denied' USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION 'Unknown authority command' USING ERRCODE = '22023';
  END CASE;
  IF action = 'governance.policy.change' AND (state->'settings') ? 'commerce' THEN
    -- Policy activation carries forward the active routes. Take the whole
    -- qualification set in sorted order before any seller, merchant or binding lock.
    PERFORM governance_access.lock_publication_evidence(env, context->>'deployment', state->'settings', state->'settings');
  ELSE
    PERFORM governance_access.lock_identity_qualification(env, context->>'deployment', state->'settings'->'identity'->>'qualification');
  END IF;
  PERFORM governance_access.assert_identity_policy(context, state->'settings', (state->>'id')::uuid, (state->>'catalogId')::uuid);
  PERFORM governance_access.command_time(context);
  RETURN state;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION governance_access.activate_governance_policy(context jsonb, request jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  env public.governance_environment := (context->>'environment')::public.governance_environment;
  actor uuid := (context->>'actorId')::uuid;
  state jsonb;
  old_policy jsonb;
  new_policy jsonb;
  permissions jsonb;
  member_roles text[];
  predecessor public.config_publications;
  audit public.operator_actions;
  publication_id uuid := gen_random_uuid();
BEGIN
  state := governance_access.authorize_command(context, 'governance.policy.change', request);
  old_policy := state->'settings'->'governance';
  audit := governance_access.command_replay(env, actor, 'governance.policy.change', request,
    governance_access.legacy_settings_digest('governance.policy.change', request || jsonb_build_object('environment', env)));
  IF audit.id IS NOT NULL THEN
    PERFORM governance_access.finish_command(context, state);
    RETURN governance_access.command_receipt(audit);
  END IF;
  SELECT * INTO STRICT predecessor FROM public.config_publications WHERE environment = env AND id = (state->>'id')::uuid;
  IF (request->'expectedActivePublication'->'publication'->>'id')::uuid IS DISTINCT FROM predecessor.id
    OR (request->'expectedActivePublication'->'publication'->>'version')::integer IS DISTINCT FROM predecessor.version THEN
    RAISE EXCEPTION 'Active predecessor changed' USING ERRCODE = '23505';
  END IF;
  IF jsonb_typeof(request->'policy') IS DISTINCT FROM 'object' OR request->'policy' ?| ARRAY['version','environment']
    OR governance_access.normalized_role_policy(request->'policy') IS NOT DISTINCT FROM
      governance_access.normalized_role_policy(old_policy - ARRAY['version','environment']) THEN
    RAISE EXCEPTION 'Invalid role-policy change' USING ERRCODE = '22023';
  END IF;
  new_policy := governance_access.normalized_role_policy(request->'policy') ||
    jsonb_build_object('version', gen_random_uuid(), 'environment', env);
  SELECT coalesce(jsonb_agg(p), '[]') INTO permissions FROM governance_access.account_permissions(env, old_policy, actor) p;
  SELECT array_agg(a.role_id) INTO member_roles FROM public.privileged_role_assignments a
    WHERE a.environment = env AND a.account_id = actor AND a.revoked_at IS NULL;
  IF EXISTS (
    SELECT FROM jsonb_array_elements(new_policy->'roles') r
    WHERE EXISTS (
      SELECT FROM jsonb_array_elements(old_policy->'roles') old
      WHERE old.value->>'id' = r.value->>'id' AND old.value->>'kind' IS DISTINCT FROM r.value->>'kind'
    ) OR (NOT EXISTS (SELECT FROM jsonb_array_elements(old_policy->'roles') old WHERE old.value->>'id' = r.value->>'id')
      AND EXISTS (SELECT FROM public.settings_versions s CROSS JOIN LATERAL jsonb_array_elements(s.settings->'governance'->'roles') prior
        WHERE s.environment = env AND prior.value->>'id' = r.value->>'id'))
    OR EXISTS (SELECT FROM governance_access.role_permissions(new_policy, ARRAY[r.value->>'id']) p
      WHERE NOT permissions @> jsonb_build_array(p) AND NOT EXISTS (
        SELECT FROM governance_access.role_permissions(old_policy, ARRAY[r.value->>'id']) old_p WHERE old_p = p))
  ) OR EXISTS (
    SELECT FROM public.privileged_role_assignments a WHERE a.environment = env AND a.revoked_at IS NULL
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(new_policy->'roles') r
        WHERE r.value->>'id' = a.role_id AND r.value->>'kind' = a.role_kind)
  ) OR EXISTS (
    SELECT FROM governance_access.role_permissions(new_policy, member_roles) p
    WHERE NOT EXISTS (SELECT FROM governance_access.role_permissions(old_policy, member_roles) prior WHERE prior = p)
  ) OR EXISTS (
    SELECT FROM governance_access.account_permissions(env, new_policy, actor) p
    WHERE NOT permissions @> jsonb_build_array(p)
  ) OR EXISTS (
    SELECT FROM jsonb_array_elements_text(new_policy->'ownerRoles') r
    WHERE NOT old_policy->'ownerRoles' ? r AND (r = ANY(member_roles) OR
      NOT permissions @> jsonb_build_array(jsonb_build_object('action','governance.role.grant','role',r)))
  ) THEN
    RAISE EXCEPTION 'Governed role-policy change exceeds authority' USING ERRCODE = '42501';
  END IF;
  PERFORM governance_access.assert_continuity(env, new_policy, (state->>'owner')::uuid, context->>'issuer');
  audit := governance_access.command_audit(env, actor, 'governance.policy.change', request, publication_id,
    jsonb_build_object('priorPolicyVersion', old_policy->'version', 'policyVersion', new_policy->'version'));
  PERFORM governance_access.store_publication(env, actor, predecessor, publication_id, gen_random_uuid(),
    predecessor.catalog_id, jsonb_set(state->'settings', '{governance}', new_policy), audit.id, NULL);
  SET CONSTRAINTS public.freeze_publication_catalog IMMEDIATE;
  IF audit.id IS NULL THEN RAISE EXCEPTION 'Command audit unavailable' USING ERRCODE = '55000'; END IF;
  IF (state->'settings') ? 'commerce' THEN
    PERFORM governance_access.check_candidate_routes(env, context->>'deployment', state->'settings');
  END IF;
  PERFORM governance_access.finish_command(context, state);
  RETURN governance_access.command_receipt(audit);
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_access.read_ledger_comparison(bound_environment public.governance_environment, since timestamptz)
RETURNS TABLE (merchant_account_id uuid, event_id uuid, provider_event_id text, provider_transaction_ref text,
  event_type text, payment_id uuid, observed_at timestamptz, disposition text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT m.id, e.id AS event_id, e.provider_event_id, e.provider_transaction_ref, e.event_type,
    CASE WHEN original.id IS NOT NULL THEN p.id END, e.received_at AS observed_at,
    CASE WHEN e.processing_state = 'processed' THEN coalesce(
      CASE WHEN original.id IS NOT NULL THEN p.status END, 'legacy_payment') ELSE e.processing_state END
  FROM public.webhook_events e JOIN public.payment_merchant_accounts m ON m.id = e.merchant_account_id
  LEFT JOIN public.payments p ON p.id = e.payment_id AND p.merchant_account_id = m.id
  LEFT JOIN LATERAL commerce_access.billing_original_capture($1, p) original ON p.id IS NOT NULL
  WHERE m.environment = $1 AND commerce_access.billing_local($1) AND isfinite($2) AND e.received_at >= $2
  UNION ALL
  SELECT o.merchant_account_id,o.id,o.provider_event_id,o.transaction_ref,'provider.observation',NULL::uuid,o.received_at,o.reason
  FROM commerce_access.provider_ingress_observations o
  WHERE o.environment = $1 AND commerce_access.billing_local($1) AND isfinite($2) AND o.received_at >= $2
  ORDER BY observed_at, event_id
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_access.required_credentials(
  bound_environment public.governance_environment, bound_deployment text
) RETURNS TABLE (provider text, api_credential_ref text, webhook_secret_ref text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE required public.payment_merchant_accounts[];
BEGIN
  SELECT array_agg(m ORDER BY m.id) INTO required
  FROM public.payment_merchant_accounts m
  WHERE m.environment = bound_environment AND bound_environment IN ('test','development')
    AND m.state IN ('active','drain_only') AND EXISTS (
      SELECT FROM public.settlement_route_versions v
      JOIN public.release_approvals a ON a.environment = v.environment AND a.id = v.release_approval_id
      WHERE v.environment = m.environment AND v.merchant_account_id = m.id AND a.deployment_id = bound_deployment
    );
  IF EXISTS (SELECT FROM unnest(required) AS m WHERE m.provider = 'dodo'
    AND NOT commerce_access.has_provisioned_merchant_binding(bound_environment,bound_deployment,m.id)) THEN
    RAISE EXCEPTION 'Provider merchant binding unavailable' USING ERRCODE = '55000';
  END IF;
  RETURN QUERY SELECT DISTINCT m.provider, m.api_credential_ref, m.webhook_secret_ref FROM unnest(required) AS m;
END
$$;
--> statement-breakpoint
DO $$
DECLARE entry regprocedure;
BEGIN
  FOR entry IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'commerce_access' AND (starts_with(p.proname,'dodo_') OR p.proname IN
      ('has_provisioned_merchant_binding','read_dodo_verifier_candidates','record_dodo_evidence','read_dodo_invocation_target'))
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, resume_provider_verifier, resume_commerce_runtime,
      resume_governance_runtime, resume_governance_bootstrap, resume_governance_publish, resume_governance_authority,
      resume_identity_runtime, resume_privacy_runtime, resume_eligibility_runtime, resume_policy_runtime', entry);
  END LOOP;
END
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.read_dodo_verifier_candidates(),
  commerce_access.record_dodo_evidence(uuid,uuid,jsonb), commerce_access.read_dodo_invocation_target(text,uuid)
  TO resume_provider_verifier;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.has_provisioned_merchant_binding(public.governance_environment,text,uuid)
  TO resume_commerce_runtime;
