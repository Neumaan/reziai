CREATE TABLE "payment_merchant_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" "governance_environment" NOT NULL,
	"seller_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_merchant_ref" text NOT NULL,
	"api_credential_ref" text NOT NULL,
	"webhook_secret_ref" text NOT NULL,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_merchant_accounts_environment_id_unique" UNIQUE("environment","id"),
	CONSTRAINT "payment_merchant_accounts_seller_binding_unique" UNIQUE("environment","id","seller_id"),
	CONSTRAINT "payment_merchant_accounts_provider_ref_unique" UNIQUE("environment","provider","provider_merchant_ref"),
	CONSTRAINT "payment_merchant_accounts_provider" CHECK ("payment_merchant_accounts"."provider" in ('dodo', 'paddle')),
	CONSTRAINT "payment_merchant_accounts_state" CHECK ("payment_merchant_accounts"."state" in ('active', 'drain_only', 'retired')),
	CONSTRAINT "payment_merchant_accounts_refs" CHECK (
    "payment_merchant_accounts"."provider_merchant_ref" ~ '^[A-Za-z0-9._-]{1,128}$'
    and "payment_merchant_accounts"."api_credential_ref" ~ '^[a-z][a-z0-9.-]{0,63}$'
    and "payment_merchant_accounts"."webhook_secret_ref" ~ '^[a-z][a-z0-9.-]{0,63}$')
);
--> statement-breakpoint
CREATE TABLE "release_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" "governance_environment" NOT NULL,
	"deployment_id" text NOT NULL,
	"signer_account_id" uuid NOT NULL,
	"designation_version" integer NOT NULL,
	"publication_id" uuid NOT NULL,
	"catalog_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"target_evidence_digest" text NOT NULL,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "release_approvals_environment_id_unique" UNIQUE("environment","id"),
	CONSTRAINT "release_approvals_local_only" CHECK ("release_approvals"."environment" in ('test', 'development')),
	CONSTRAINT "release_approvals_shape" CHECK ("release_approvals"."designation_version" > 0
    and "release_approvals"."target_evidence_digest" ~ '^[0-9a-f]{64}$'
    and "release_approvals"."purpose" in ('commerce-route', 'commerce-transition'))
);
--> statement-breakpoint
CREATE TABLE "seller_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" "governance_environment" NOT NULL,
	"founder_account_id" uuid NOT NULL,
	"support_contact_ref" text NOT NULL,
	"state" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "seller_profiles_environment_id_unique" UNIQUE("environment","id"),
	CONSTRAINT "seller_profiles_local_only" CHECK ("seller_profiles"."environment" in ('test', 'development')),
	CONSTRAINT "seller_profiles_state" CHECK ("seller_profiles"."state" in ('active', 'retired'))
);
--> statement-breakpoint
CREATE TABLE "seller_transitions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" "governance_environment" NOT NULL,
	"source_route_version_id" uuid,
	"target_route_version_id" uuid,
	"expected_publication_id" uuid NOT NULL,
	"outgoing_reconciliation_id" uuid,
	"release_approval_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"cutover_publication_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "seller_transitions_route_request_unique" UNIQUE("environment","request_id","target_route_version_id"),
	CONSTRAINT "seller_transitions_route_change" CHECK ("seller_transitions"."source_route_version_id" is distinct from "seller_transitions"."target_route_version_id"
    and ("seller_transitions"."source_route_version_id" is null) = ("seller_transitions"."outgoing_reconciliation_id" is null))
);
--> statement-breakpoint
CREATE TABLE "settlement_reconciliations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" "governance_environment" NOT NULL,
	"merchant_account_id" uuid NOT NULL,
	"route_version_id" uuid NOT NULL,
	"coverage_ref" text NOT NULL,
	"balances" jsonb NOT NULL,
	"open_obligations_disposition" text NOT NULL,
	"state" text NOT NULL,
	"verifier_account_id" uuid NOT NULL,
	"evidence_ref" text NOT NULL,
	"verified_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "settlement_reconciliations_environment_id_unique" UNIQUE("environment","id"),
	CONSTRAINT "settlement_reconciliations_state" CHECK ("settlement_reconciliations"."state" in ('verified', 'pending', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "settlement_route_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" "governance_environment" NOT NULL,
	"seller_id" uuid NOT NULL,
	"merchant_account_id" uuid NOT NULL,
	"route_key" text NOT NULL,
	"version" integer NOT NULL,
	"supported_markets" jsonb NOT NULL,
	"charge_currency" text NOT NULL,
	"remittance_currency" text NOT NULL,
	"bank_credit_currency" text NOT NULL,
	"seller_disclosure_ref" text NOT NULL,
	"seller_disclosure_label" text NOT NULL,
	"settlement_account_ref" text NOT NULL,
	"evidence_ref" text NOT NULL,
	"release_approval_id" uuid NOT NULL,
	"digest_sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "settlement_route_versions_environment_id_unique" UNIQUE("environment","id"),
	CONSTRAINT "settlement_route_versions_merchant_binding_unique" UNIQUE("environment","id","merchant_account_id"),
	CONSTRAINT "settlement_route_versions_key_unique" UNIQUE("environment","route_key","version"),
	CONSTRAINT "settlement_route_versions_shape" CHECK ("settlement_route_versions"."version" > 0
    and jsonb_typeof("settlement_route_versions"."supported_markets") = 'array'
    and "settlement_route_versions"."route_key" ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    and "settlement_route_versions"."charge_currency" ~ '^[A-Z]{3}$'
    and "settlement_route_versions"."remittance_currency" ~ '^[A-Z]{3}$'
    and "settlement_route_versions"."bank_credit_currency" ~ '^[A-Z]{3}$'
    and "settlement_route_versions"."digest_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "payment_merchant_accounts" ADD CONSTRAINT "payment_merchant_accounts_seller_fk" FOREIGN KEY ("environment","seller_id") REFERENCES "public"."seller_profiles"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_approvals" ADD CONSTRAINT "release_approvals_signer_account_id_accounts_id_fk" FOREIGN KEY ("signer_account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_approvals" ADD CONSTRAINT "release_approvals_publication_fk" FOREIGN KEY ("environment","publication_id") REFERENCES "public"."config_publications"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_approvals" ADD CONSTRAINT "release_approvals_catalog_fk" FOREIGN KEY ("environment","catalog_id") REFERENCES "public"."catalog_versions"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seller_profiles" ADD CONSTRAINT "seller_profiles_founder_account_id_accounts_id_fk" FOREIGN KEY ("founder_account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seller_profiles" ADD CONSTRAINT "seller_profiles_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seller_transitions" ADD CONSTRAINT "seller_transitions_actor_id_accounts_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seller_transitions" ADD CONSTRAINT "seller_transitions_source_fk" FOREIGN KEY ("environment","source_route_version_id") REFERENCES "public"."settlement_route_versions"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seller_transitions" ADD CONSTRAINT "seller_transitions_target_fk" FOREIGN KEY ("environment","target_route_version_id") REFERENCES "public"."settlement_route_versions"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seller_transitions" ADD CONSTRAINT "seller_transitions_expected_pub_fk" FOREIGN KEY ("environment","expected_publication_id") REFERENCES "public"."config_publications"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seller_transitions" ADD CONSTRAINT "seller_transitions_cutover_pub_fk" FOREIGN KEY ("environment","cutover_publication_id") REFERENCES "public"."config_publications"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seller_transitions" ADD CONSTRAINT "seller_transitions_reconciliation_fk" FOREIGN KEY ("environment","outgoing_reconciliation_id") REFERENCES "public"."settlement_reconciliations"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seller_transitions" ADD CONSTRAINT "seller_transitions_approval_fk" FOREIGN KEY ("environment","release_approval_id") REFERENCES "public"."release_approvals"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_reconciliations" ADD CONSTRAINT "settlement_reconciliations_verifier_account_id_accounts_id_fk" FOREIGN KEY ("verifier_account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_reconciliations" ADD CONSTRAINT "settlement_reconciliations_route_fk" FOREIGN KEY ("environment","route_version_id","merchant_account_id") REFERENCES "public"."settlement_route_versions"("environment","id","merchant_account_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_route_versions" ADD CONSTRAINT "settlement_route_versions_merchant_fk" FOREIGN KEY ("environment","merchant_account_id","seller_id") REFERENCES "public"."payment_merchant_accounts"("environment","id","seller_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_route_versions" ADD CONSTRAINT "settlement_route_versions_approval_fk" FOREIGN KEY ("environment","release_approval_id") REFERENCES "public"."release_approvals"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payment_merchant_accounts_seller_idx" ON "payment_merchant_accounts" USING btree ("environment","seller_id");--> statement-breakpoint
CREATE INDEX "release_approvals_signer_idx" ON "release_approvals" USING btree ("signer_account_id");--> statement-breakpoint
CREATE INDEX "release_approvals_publication_idx" ON "release_approvals" USING btree ("environment","publication_id");--> statement-breakpoint
CREATE INDEX "release_approvals_catalog_idx" ON "release_approvals" USING btree ("environment","catalog_id");--> statement-breakpoint
CREATE INDEX "seller_profiles_founder_idx" ON "seller_profiles" USING btree ("founder_account_id");--> statement-breakpoint
CREATE INDEX "seller_profiles_creator_idx" ON "seller_profiles" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "seller_transitions_source_idx" ON "seller_transitions" USING btree ("environment","source_route_version_id");--> statement-breakpoint
CREATE INDEX "seller_transitions_target_idx" ON "seller_transitions" USING btree ("environment","target_route_version_id");--> statement-breakpoint
CREATE INDEX "seller_transitions_expected_pub_idx" ON "seller_transitions" USING btree ("environment","expected_publication_id");--> statement-breakpoint
CREATE INDEX "seller_transitions_cutover_pub_idx" ON "seller_transitions" USING btree ("environment","cutover_publication_id");--> statement-breakpoint
CREATE INDEX "seller_transitions_reconciliation_idx" ON "seller_transitions" USING btree ("environment","outgoing_reconciliation_id");--> statement-breakpoint
CREATE INDEX "seller_transitions_approval_idx" ON "seller_transitions" USING btree ("environment","release_approval_id");--> statement-breakpoint
CREATE INDEX "seller_transitions_actor_idx" ON "seller_transitions" USING btree ("actor_id");--> statement-breakpoint
CREATE INDEX "settlement_reconciliations_route_idx" ON "settlement_reconciliations" USING btree ("environment","route_version_id","merchant_account_id");--> statement-breakpoint
CREATE INDEX "settlement_reconciliations_verifier_idx" ON "settlement_reconciliations" USING btree ("verifier_account_id");--> statement-breakpoint
CREATE INDEX "settlement_route_versions_merchant_idx" ON "settlement_route_versions" USING btree ("environment","merchant_account_id","seller_id");--> statement-breakpoint
CREATE INDEX "settlement_route_versions_approval_idx" ON "settlement_route_versions" USING btree ("environment","release_approval_id");--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'resume_commerce_runtime') THEN
    CREATE ROLE resume_commerce_runtime NOLOGIN NOINHERIT;
  END IF;
END
$$;
--> statement-breakpoint
CREATE SCHEMA commerce_access;
--> statement-breakpoint
REVOKE ALL ON SCHEMA commerce_access FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA commerce_access TO resume_commerce_runtime;
--> statement-breakpoint
REVOKE ALL ON public.seller_profiles, public.payment_merchant_accounts, public.settlement_route_versions,
  public.release_approvals, public.settlement_reconciliations, public.seller_transitions
  FROM PUBLIC, resume_commerce_runtime;
--> statement-breakpoint
GRANT SELECT ON public.seller_profiles, public.payment_merchant_accounts, public.settlement_route_versions,
  public.release_approvals, public.settlement_reconciliations, public.seller_transitions TO resume_governance_runtime;
--> statement-breakpoint
GRANT INSERT ON public.release_approvals, public.seller_transitions TO resume_governance_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_access.reject_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Commerce evidence is append-only' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.reject_mutation() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION commerce_access.guard_registry_state() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (to_jsonb(OLD) - 'state') IS DISTINCT FROM (to_jsonb(NEW) - 'state')
    OR (OLD.state IS DISTINCT FROM NEW.state AND NOT (
      (OLD.state = 'active' AND NEW.state IN ('drain_only', 'retired'))
      OR (OLD.state = 'drain_only' AND NEW.state = 'retired')
    ))
  THEN
    RAISE EXCEPTION 'Commerce registry identity is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.guard_registry_state() FROM PUBLIC;
--> statement-breakpoint
DO $$
DECLARE
  ledger text;
BEGIN
  FOREACH ledger IN ARRAY ARRAY['release_approvals', 'settlement_route_versions', 'settlement_reconciliations', 'seller_transitions']
  LOOP
    EXECUTE format('CREATE TRIGGER commerce_no_change BEFORE UPDATE OR DELETE ON public.%I
      FOR EACH ROW EXECUTE FUNCTION commerce_access.reject_mutation()', ledger);
  END LOOP;
  FOREACH ledger IN ARRAY ARRAY['seller_profiles', 'payment_merchant_accounts']
  LOOP
    EXECUTE format('CREATE TRIGGER commerce_guard_state BEFORE UPDATE ON public.%I
      FOR EACH ROW EXECUTE FUNCTION commerce_access.guard_registry_state()', ledger);
    EXECUTE format('CREATE TRIGGER commerce_no_delete BEFORE DELETE ON public.%I
      FOR EACH ROW EXECUTE FUNCTION commerce_access.reject_mutation()', ledger);
  END LOOP;
  FOREACH ledger IN ARRAY ARRAY['seller_profiles', 'payment_merchant_accounts', 'release_approvals',
    'settlement_route_versions', 'settlement_reconciliations', 'seller_transitions']
  LOOP
    EXECUTE format('CREATE TRIGGER commerce_no_truncate BEFORE TRUNCATE ON public.%I
      FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.reject_mutation()', ledger);
  END LOOP;
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.verify_founder() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.accounts a
    JOIN public.auth_identities i ON i.account_id = a.id AND i.revoked_at IS NULL
    JOIN public.privileged_role_assignments r ON r.account_id = a.id
    WHERE a.id = NEW.founder_account_id AND a.state = 'active' AND a.deleted_at IS NULL
      AND r.environment = NEW.environment AND r.role_kind = 'founder' AND r.revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Supplier must be a verified founder' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.verify_founder() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER commerce_verified_founder BEFORE INSERT ON public.seller_profiles
  FOR EACH ROW EXECUTE FUNCTION commerce_access.verify_founder();
--> statement-breakpoint
CREATE FUNCTION commerce_access.is_route_qualified(
  bound_environment public.governance_environment, route jsonb, evidence jsonb, now_ms bigint, approval_digest text
) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT (
    bound_environment IN ('test', 'development')
    AND now_ms >= 0
    AND jsonb_typeof(route) = 'object'
    AND jsonb_typeof(evidence) = 'object'
    AND evidence->>'kind' = 'commerce-seller-route'
    AND evidence->>'environment' = bound_environment::text
    AND evidence->>'source' = 'local-publication'
    AND evidence->>'status' = 'current'
    AND evidence->>'releaseOwnerApprovalDigest' = approval_digest
    AND approval_digest ~ '^[a-f0-9]{64}$'
    AND evidence->>'id' = route->>'qualification'
    AND (CASE WHEN NOT (evidence ? 'expiresAtMs') THEN true
              WHEN jsonb_typeof(evidence->'expiresAtMs') = 'number'
                AND evidence->>'expiresAtMs' ~ '^[0-9]{1,16}$'
              THEN (evidence->>'expiresAtMs')::numeric > now_ms
              ELSE false END)
    AND (evidence - ARRAY['kind', 'id', 'environment', 'source', 'status', 'expiresAtMs', 'releaseOwnerApprovalDigest'])
      = (route - 'qualification')
  ) IS TRUE
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.is_route_qualified(public.governance_environment, jsonb, jsonb, bigint, text) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION commerce_access.assert_registry_route(
  bound_environment public.governance_environment, bound_deployment text, route jsonb, evidence jsonb
) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.settlement_route_versions v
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
    FOR SHARE OF m, s
  )
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.assert_registry_route(public.governance_environment, text, jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA commerce_access TO resume_governance_runtime;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.assert_registry_route(public.governance_environment, text, jsonb, jsonb)
  TO resume_governance_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_access.resolve_originating_merchant(
  bound_environment public.governance_environment, merchant_account uuid
) RETURNS TABLE (
  merchant_id uuid, seller_profile_id uuid, provider text, provider_merchant_ref text, api_credential_ref text,
  webhook_secret_ref text, state text
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT m.id, m.seller_id, m.provider, m.provider_merchant_ref, m.api_credential_ref, m.webhook_secret_ref,
    CASE WHEN m.state = 'active' AND EXISTS (
      SELECT 1 FROM public.active_config_publications a
      JOIN public.config_publications p ON p.environment = a.environment AND p.id = a.publication_id
      JOIN public.settings_versions s ON s.environment = p.environment AND s.id = p.settings_id
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(s.settings->'commerce'->'routes') = 'array'
          THEN s.settings->'commerce'->'routes' ELSE '[]'::jsonb END
      ) r(value)
      WHERE a.environment = m.environment AND r.value->>'merchantAccountId' = m.id::text
    ) THEN 'active' ELSE 'drain_only' END
  FROM public.payment_merchant_accounts m
  WHERE bound_environment IN ('test', 'development') AND m.environment = bound_environment
    AND m.id = merchant_account AND m.state IN ('active', 'drain_only')
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.resolve_originating_merchant(public.governance_environment, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.resolve_originating_merchant(public.governance_environment, uuid)
  TO resume_commerce_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_access.read_active_routes(
  bound_environment public.governance_environment, bound_deployment text, bound_issuer text,
  provider_session_age bigint, provider_activity_qualified boolean, provider_token_lifetime bigint
) RETURNS TABLE (
  route jsonb, publication_version integer, api_credential_ref text, webhook_secret_ref text
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  settings jsonb;
  active_version integer;
  qualification_id text;
  qualifications jsonb := '{}'::jsonb;
  evidence jsonb;
  eligibility_evidence jsonb;
  legal_payload jsonb;
  candidate jsonb;
  markets jsonb;
  offered_markets jsonb;
  current_ms bigint;
BEGIN
  IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development') OR bound_deployment IS NULL THEN
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:configuration:' || bound_environment::text, 0));
  SELECT s.settings, p.version INTO settings, active_version
  FROM public.active_config_publications a
  JOIN public.config_publications p ON p.environment = a.environment AND p.id = a.publication_id
  JOIN public.settings_versions s ON s.environment = p.environment AND s.id = p.settings_id
  WHERE a.environment = bound_environment;
  IF NOT FOUND OR jsonb_typeof(settings->'commerce'->'routes') IS DISTINCT FROM 'array'
    OR jsonb_typeof(settings->'eligibility'->'markets') IS DISTINCT FROM 'array'
    OR settings->'commerce'->>'environment' IS DISTINCT FROM bound_environment::text
    OR settings->'eligibility'->>'environment' IS DISTINCT FROM bound_environment::text
  THEN
    RETURN;
  END IF;
  IF jsonb_array_length(settings->'commerce'->'routes') NOT BETWEEN 1 AND 64
    OR jsonb_array_length(settings->'eligibility'->'markets') NOT BETWEEN 1 AND 64 THEN
    RETURN;
  END IF;

  FOR qualification_id IN
    SELECT id FROM (
      SELECT settings->'identity'->>'qualification' AS id
      UNION SELECT settings->'legal'->>'qualification'
      UNION SELECT value->>'qualification' FROM jsonb_array_elements(settings->'commerce'->'routes')
      UNION SELECT value->>'qualification' FROM jsonb_array_elements(settings->'eligibility'->'markets')
    ) identifiers WHERE id IS NOT NULL ORDER BY id
  LOOP
    SELECT q.evidence INTO evidence FROM public.identity_qualifications q
    WHERE q.environment = bound_environment AND q.deployment_id = bound_deployment AND q.id = qualification_id
    FOR SHARE;
    IF FOUND THEN
      qualifications := qualifications || jsonb_build_object(qualification_id, evidence);
    END IF;
  END LOOP;
  legal_payload := policy_access.active_legal_snapshot(bound_environment, bound_deployment);
  PERFORM m.id FROM public.settlement_route_versions v
    JOIN public.payment_merchant_accounts m ON m.environment = v.environment AND m.id = v.merchant_account_id
    JOIN public.seller_profiles s ON s.environment = v.environment AND s.id = v.seller_id
    WHERE v.environment = bound_environment AND EXISTS (
      SELECT FROM jsonb_array_elements(settings->'commerce'->'routes') proposed
      WHERE proposed->>'routeVersionId' = v.id::text
    ) ORDER BY m.id, s.id FOR SHARE OF m, s;
  current_ms := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
  IF policy_access.is_identity_qualified(bound_environment, bound_issuer, provider_session_age,
      provider_activity_qualified, provider_token_lifetime, legal_payload->'snapshot',
      legal_payload->'identityQualification', current_ms) IS NOT TRUE
    OR policy_access.is_legal_snapshot_valid(bound_environment, legal_payload->'snapshot',
      legal_payload->'legalQualification', legal_payload->'bundleSnapshot', current_ms) IS NOT TRUE
  THEN
    RETURN;
  END IF;

  SELECT coalesce(jsonb_agg(value), '[]'::jsonb) INTO eligibility_evidence FROM jsonb_each(qualifications);
  markets := settings->'eligibility'->'markets';
  IF EXISTS (
    SELECT FROM jsonb_array_elements(markets) market(definition)
    WHERE eligibility_access.is_market_qualified(bound_environment, market.definition, eligibility_evidence, current_ms) IS NOT TRUE
  ) THEN
    RETURN;
  END IF;
  FOR candidate IN SELECT value FROM jsonb_array_elements(settings->'commerce'->'routes') LOOP
    offered_markets := candidate->'supportedMarkets';
    IF jsonb_typeof(offered_markets) IS DISTINCT FROM 'array'
      OR candidate->>'sellerProfileId' IS DISTINCT FROM settings->'commerce'->>'activeSellerProfileId'
      OR commerce_access.assert_registry_route(bound_environment, bound_deployment, candidate,
        qualifications->(candidate->>'qualification')) IS NOT TRUE THEN
      RETURN;
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(offered_markets) offered(code)
      WHERE NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(markets) market(definition)
        WHERE market.definition->>'code' = offered.code AND eligibility_access.is_market_qualified(
          bound_environment, market.definition, eligibility_evidence, current_ms
        ) IS TRUE
      )
      OR policy_access.scope_allows(settings->'legal'->'contractual'->'acceptanceScope'->'marketScope',
        'all-qualified', 'markets', offered.code) IS NOT TRUE
    ) THEN
      RETURN;
    END IF;
  END LOOP;
  RETURN QUERY SELECT candidate_route.value, active_version, m.api_credential_ref, m.webhook_secret_ref
    FROM jsonb_array_elements(settings->'commerce'->'routes') candidate_route
    JOIN public.payment_merchant_accounts m ON m.environment = bound_environment
      AND m.id::text = candidate_route.value->>'merchantAccountId';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.read_active_routes(public.governance_environment, text, text, bigint, boolean, bigint) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.read_active_routes(public.governance_environment, text, text, bigint, boolean, bigint)
  TO resume_commerce_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_access.resolve_active_route(
  bound_environment public.governance_environment, bound_deployment text, bound_issuer text,
  provider_session_age bigint, provider_activity_qualified boolean, provider_token_lifetime bigint,
  requested_market text, requested_currency text
) RETURNS TABLE (
  route jsonb, publication_version integer, api_credential_ref text, webhook_secret_ref text
)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH matching AS (
    SELECT resolved.route, resolved.publication_version, resolved.api_credential_ref, resolved.webhook_secret_ref
    FROM commerce_access.read_active_routes(bound_environment, bound_deployment, bound_issuer, provider_session_age,
      provider_activity_qualified, provider_token_lifetime) resolved
    WHERE resolved.route->'supportedMarkets' ? requested_market AND resolved.route->>'chargeCurrency' = requested_currency
  )
  SELECT * FROM matching WHERE (SELECT count(*) FROM matching) = 1
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.resolve_active_route(public.governance_environment, text, text, bigint, boolean, bigint, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.resolve_active_route(public.governance_environment, text, text, bigint, boolean, bigint, text, text)
  TO resume_commerce_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_access.required_credentials(
  bound_environment public.governance_environment, bound_deployment text
) RETURNS TABLE (provider text, api_credential_ref text, webhook_secret_ref text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT DISTINCT m.provider, m.api_credential_ref, m.webhook_secret_ref
  FROM public.payment_merchant_accounts m
  JOIN public.settlement_route_versions v ON v.environment = m.environment AND v.merchant_account_id = m.id
  JOIN public.release_approvals a ON a.environment = v.environment AND a.id = v.release_approval_id
  WHERE bound_environment IN ('test', 'development') AND m.environment = bound_environment
    AND a.deployment_id = bound_deployment AND m.state IN ('active', 'drain_only')
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.required_credentials(public.governance_environment, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.required_credentials(public.governance_environment, text)
  TO resume_commerce_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_access.guard_route_qualification() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.evidence->>'kind' = 'commerce-seller-route' THEN
      RAISE EXCEPTION 'Commerce route qualification is immutable' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.evidence->>'kind' = 'commerce-seller-route' OR NEW.evidence->>'kind' = 'commerce-seller-route' THEN
    IF OLD.environment IS DISTINCT FROM NEW.environment OR OLD.deployment_id IS DISTINCT FROM NEW.deployment_id
      OR OLD.id IS DISTINCT FROM NEW.id
      OR (OLD.evidence - ARRAY['status', 'expiresAtMs']) IS DISTINCT FROM
        (NEW.evidence - ARRAY['status', 'expiresAtMs'])
      OR (OLD.evidence->>'status' IS DISTINCT FROM NEW.evidence->>'status'
        AND NOT (OLD.evidence->>'status' = 'current' AND NEW.evidence->>'status' IN ('revoked', 'superseded')) IS TRUE)
      OR (OLD.evidence->'expiresAtMs' IS DISTINCT FROM NEW.evidence->'expiresAtMs' AND NOT (
        CASE WHEN jsonb_typeof(NEW.evidence->'expiresAtMs') = 'number'
          AND NEW.evidence->>'expiresAtMs' ~ '^[1-9][0-9]{0,15}$'
        THEN NOT (OLD.evidence ? 'expiresAtMs') OR
          (NEW.evidence->>'expiresAtMs')::numeric <= (OLD.evidence->>'expiresAtMs')::numeric
        ELSE false END
      ) IS TRUE)
    THEN
      RAISE EXCEPTION 'Commerce route qualification is immutable' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.guard_route_qualification() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER commerce_route_qualification_monotonic BEFORE UPDATE OR DELETE ON public.identity_qualifications
  FOR EACH ROW EXECUTE FUNCTION commerce_access.guard_route_qualification();
