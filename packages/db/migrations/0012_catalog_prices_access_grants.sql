CREATE TABLE "access_grant_events" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
        "grant_id" uuid NOT NULL,
        "account_id" uuid NOT NULL,
        "payment_id" uuid NOT NULL,
        "event_type" text NOT NULL,
        "authority" text NOT NULL,
        "case_ref" text NOT NULL,
        "event_ref" text NOT NULL,
        "reason" text NOT NULL,
        "evidence_digest" "bytea" NOT NULL,
        "occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
        CONSTRAINT "access_grant_events_type" CHECK ("access_grant_events"."event_type" in ('granted', 'revoked', 'restored')),
        CONSTRAINT "access_grant_events_authority" CHECK ("access_grant_events"."authority" in ('settlement', 'refund', 'dispute')),
        CONSTRAINT "access_grant_events_shape" CHECK (
    "access_grant_events"."case_ref" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
    and "access_grant_events"."event_ref" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
    and char_length("access_grant_events"."reason") between 1 and 500
    and octet_length("access_grant_events"."evidence_digest") between 32 and 64)
);
--> statement-breakpoint
CREATE TABLE "access_grants" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
        "account_id" uuid NOT NULL,
        "payment_id" uuid NOT NULL,
        "starts_at" timestamp with time zone NOT NULL,
        "ends_at" timestamp with time zone NOT NULL,
        "state" text NOT NULL,
        "revoked_at" timestamp with time zone,
        "revoke_reason" text,
        "created_at" timestamp with time zone DEFAULT now() NOT NULL,
        CONSTRAINT "access_grants_payment_unique" UNIQUE("payment_id"),
        CONSTRAINT "access_grants_account_owner_unique" UNIQUE("id","account_id"),
        CONSTRAINT "access_grants_state" CHECK ("access_grants"."state" in ('granted', 'revoked')),
        CONSTRAINT "access_grants_duration" CHECK (
    isfinite("access_grants"."starts_at") and isfinite("access_grants"."ends_at")
    and "access_grants"."ends_at" = "access_grants"."starts_at" + interval '720 hours'),
        CONSTRAINT "access_grants_revoked_at_consistency" CHECK (("access_grants"."state" = 'revoked') = ("access_grants"."revoked_at" is not null)),
        CONSTRAINT "access_grants_revoke_reason_consistency" CHECK ("access_grants"."state" <> 'revoked' or "access_grants"."revoke_reason" is not null)
);
--> statement-breakpoint
CREATE TABLE "catalog_prices" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
        "catalog_version_id" uuid NOT NULL,
        "route_version_id" uuid NOT NULL,
        "sku" text NOT NULL,
        "market" text NOT NULL,
        "currency" char(3) NOT NULL,
        "amount_minor" bigint NOT NULL,
        "purchased_terms" jsonb NOT NULL,
        "provider_price_ref" text NOT NULL,
        CONSTRAINT "catalog_prices_catalog_sku_market_currency" UNIQUE("catalog_version_id","sku","market","currency"),
        CONSTRAINT "catalog_prices_amount_positive" CHECK ("catalog_prices"."amount_minor" > 0),
        CONSTRAINT "catalog_prices_shape" CHECK (
    "catalog_prices"."sku" ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    and char_length("catalog_prices"."market") between 2 and 32
    and "catalog_prices"."market" ~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'
    and "catalog_prices"."currency" ~ '^[A-Z]{3}$'
    and "catalog_prices"."provider_price_ref" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
        CONSTRAINT "catalog_prices_terms_shape" CHECK (
    jsonb_typeof("catalog_prices"."purchased_terms") = 'object'
    and "catalog_prices"."purchased_terms" ?& array['durationDays', 'allowances', 'refundTermsRef', 'expiryTermsRef']
    and coalesce("catalog_prices"."purchased_terms"->>'durationDays', '') = '30'
    and coalesce("catalog_prices"."purchased_terms"->>'refundTermsRef', '') ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    and coalesce("catalog_prices"."purchased_terms"->>'expiryTermsRef', '') ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    and jsonb_typeof("catalog_prices"."purchased_terms"->'allowances') = 'object'
    and ("catalog_prices"."purchased_terms"->'allowances') ?& array['allowancesSchemaVersion', 'units']
    and coalesce("catalog_prices"."purchased_terms"->'allowances'->>'allowancesSchemaVersion', '') = '1'
    and jsonb_typeof("catalog_prices"."purchased_terms"->'allowances'->'units') = 'array'
    and jsonb_array_length("catalog_prices"."purchased_terms"->'allowances'->'units') between 1 and 16
    and octet_length("catalog_prices"."purchased_terms"::text) <= 4096)
);
--> statement-breakpoint
CREATE TABLE "checkouts" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
        "account_id" uuid NOT NULL,
        "catalog_price_id" uuid NOT NULL,
        "route_version_id" uuid NOT NULL,
        "request_id" uuid NOT NULL,
        "merchant_account_id" uuid NOT NULL,
        "provider_checkout_ref" text,
        "state" text NOT NULL,
        "quoted_amount_minor" bigint NOT NULL,
        "quoted_currency" char(3) NOT NULL,
        "created_at" timestamp with time zone DEFAULT now() NOT NULL,
        "expires_at" timestamp with time zone NOT NULL,
        "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
        "acceptance_id" uuid NOT NULL,
        "policy_publication_id" uuid NOT NULL,
        "accepted_contractual_version" text NOT NULL,
        "accepted_material_version" text NOT NULL,
        "accepted_bundle_digest" text NOT NULL,
        "accepted_document_versions" jsonb NOT NULL,
        "accepted_notice_version" text,
        "catalog_id" uuid NOT NULL,
        CONSTRAINT "checkouts_account_request_unique" UNIQUE("account_id","request_id"),
        CONSTRAINT "checkouts_account_owner_unique" UNIQUE("id","account_id"),
        CONSTRAINT "checkouts_merchant_owner_unique" UNIQUE("id","merchant_account_id"),
        CONSTRAINT "checkouts_quote_shape" CHECK (
    "checkouts"."quoted_amount_minor" > 0
    and "checkouts"."quoted_currency" ~ '^[A-Z]{3}$'),
        CONSTRAINT "checkouts_gate_one_pins_shape" CHECK (
    "checkouts"."accepted_contractual_version" ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    and "checkouts"."accepted_material_version" ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    and "checkouts"."accepted_bundle_digest" ~ '^[0-9a-f]{64}$'
    and jsonb_typeof("checkouts"."accepted_document_versions") = 'object'
    and ("checkouts"."accepted_notice_version" is null or "checkouts"."accepted_notice_version" ~ '^[a-z0-9][a-z0-9.-]{0,63}$'))
);
--> statement-breakpoint
CREATE TABLE "payments" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
        "checkout_id" uuid NOT NULL,
        "account_id" uuid NOT NULL,
        "merchant_account_id" uuid NOT NULL,
        "provider_transaction_ref" text NOT NULL,
        "currency" char(3) NOT NULL,
        "subtotal_minor" bigint NOT NULL,
        "tax_minor" bigint NOT NULL,
        "total_minor" bigint NOT NULL,
        "refund_minor" bigint NOT NULL,
        "status" text NOT NULL,
        "provider_updated_at" timestamp with time zone NOT NULL,
        "settled_at" timestamp with time zone,
        "created_at" timestamp with time zone DEFAULT now() NOT NULL,
        CONSTRAINT "payments_account_owner_unique" UNIQUE("id","account_id"),
        CONSTRAINT "payments_checkout_unique" UNIQUE("checkout_id"),
        CONSTRAINT "payments_merchant_transaction_unique" UNIQUE("merchant_account_id","provider_transaction_ref"),
        CONSTRAINT "payments_amounts" CHECK (
    "payments"."subtotal_minor" >= 0
    and "payments"."tax_minor" >= 0
    and "payments"."total_minor" >= 0
    and "payments"."refund_minor" >= 0
    and "payments"."refund_minor" <= "payments"."total_minor"),
        CONSTRAINT "payments_shape" CHECK (
    "payments"."currency" ~ '^[A-Z]{3}$'
    and "payments"."provider_transaction_ref" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$')
);
--> statement-breakpoint
ALTER TABLE "access_grant_events" ADD CONSTRAINT "access_grant_events_grant_fk" FOREIGN KEY ("grant_id","account_id") REFERENCES "public"."access_grants"("id","account_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_grant_events" ADD CONSTRAINT "access_grant_events_account_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_grant_events" ADD CONSTRAINT "access_grant_events_payment_fk" FOREIGN KEY ("payment_id","account_id") REFERENCES "public"."payments"("id","account_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_grants" ADD CONSTRAINT "access_grants_account_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_grants" ADD CONSTRAINT "access_grants_payment_owner_fk" FOREIGN KEY ("payment_id","account_id") REFERENCES "public"."payments"("id","account_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_prices" ADD CONSTRAINT "catalog_prices_catalog_fk" FOREIGN KEY ("catalog_version_id") REFERENCES "public"."catalog_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_prices" ADD CONSTRAINT "catalog_prices_route_fk" FOREIGN KEY ("route_version_id") REFERENCES "public"."settlement_route_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_account_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_catalog_price_fk" FOREIGN KEY ("catalog_price_id") REFERENCES "public"."catalog_prices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_route_fk" FOREIGN KEY ("route_version_id") REFERENCES "public"."settlement_route_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_merchant_fk" FOREIGN KEY ("merchant_account_id") REFERENCES "public"."payment_merchant_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_acceptance_fk" FOREIGN KEY ("acceptance_id") REFERENCES "public"."policy_acceptance_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_policy_publication_fk" FOREIGN KEY ("policy_publication_id") REFERENCES "public"."policy_bundle_snapshots"("publication_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_catalog_fk" FOREIGN KEY ("catalog_id") REFERENCES "public"."catalog_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_checkout_account_fk" FOREIGN KEY ("checkout_id","account_id") REFERENCES "public"."checkouts"("id","account_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_checkout_merchant_fk" FOREIGN KEY ("checkout_id","merchant_account_id") REFERENCES "public"."checkouts"("id","merchant_account_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_account_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_merchant_fk" FOREIGN KEY ("merchant_account_id") REFERENCES "public"."payment_merchant_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "access_grant_events_grant_type_idx" ON "access_grant_events" USING btree ("grant_id","event_type");--> statement-breakpoint
CREATE UNIQUE INDEX "access_grant_events_restored_replay_unique" ON "access_grant_events" USING btree ("grant_id","event_ref") WHERE "access_grant_events"."event_type" = 'restored';--> statement-breakpoint
CREATE UNIQUE INDEX "access_grant_events_granted_once_unique" ON "access_grant_events" USING btree ("grant_id") WHERE "access_grant_events"."event_type" = 'granted';--> statement-breakpoint
CREATE INDEX "access_grants_account_window_idx" ON "access_grants" USING btree ("account_id","starts_at","ends_at");--> statement-breakpoint
CREATE INDEX "catalog_prices_route_idx" ON "catalog_prices" USING btree ("route_version_id");--> statement-breakpoint
CREATE UNIQUE INDEX "checkouts_merchant_provider_ref_unique" ON "checkouts" USING btree ("merchant_account_id","provider_checkout_ref") WHERE "checkouts"."provider_checkout_ref" is not null;--> statement-breakpoint
CREATE INDEX "checkouts_account_idx" ON "checkouts" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "checkouts_catalog_price_idx" ON "checkouts" USING btree ("catalog_price_id");--> statement-breakpoint
CREATE INDEX "checkouts_route_idx" ON "checkouts" USING btree ("route_version_id");--> statement-breakpoint
CREATE INDEX "checkouts_merchant_idx" ON "checkouts" USING btree ("merchant_account_id");--> statement-breakpoint
CREATE INDEX "checkouts_acceptance_idx" ON "checkouts" USING btree ("acceptance_id");--> statement-breakpoint
CREATE INDEX "checkouts_policy_publication_idx" ON "checkouts" USING btree ("policy_publication_id");--> statement-breakpoint
CREATE INDEX "checkouts_catalog_idx" ON "checkouts" USING btree ("catalog_id");--> statement-breakpoint
CREATE INDEX "payments_checkout_idx" ON "payments" USING btree ("checkout_id");--> statement-breakpoint
DO $$
BEGIN
  -- Topic 12.1 §1.4.2: the one-active-pass exclusion backstop requires btree_gist. The
  -- extension is trusted, so the database owner (the restricted migration runner) installs it.
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gist') THEN
    CREATE EXTENSION btree_gist;
  END IF;
END
$$;
--> statement-breakpoint
ALTER TABLE "access_grants" ADD CONSTRAINT "access_grants_no_overlapping_active_windows"
  EXCLUDE USING gist ("account_id" WITH =, tstzrange("starts_at", "ends_at") WITH &&)
  WHERE ("access_grants"."state" = 'granted');
--> statement-breakpoint
REVOKE ALL ON "public"."catalog_prices", "public"."checkouts", "public"."payments",
  "public"."access_grants", "public"."access_grant_events"
  FROM PUBLIC, resume_commerce_runtime;
--> statement-breakpoint
REVOKE INSERT ON public.catalog_prices FROM resume_governance_runtime;
--> statement-breakpoint
GRANT SELECT ON public.catalog_prices TO resume_governance_runtime;
--> statement-breakpoint
-- Topic 12.1 §2.2: an offers change activates a fresh catalog version inside the publishSettings
-- transaction, so the publication (governance) role now creates catalog rows alongside settings.
GRANT INSERT ON "public"."catalog_versions" TO resume_governance_runtime;
--> statement-breakpoint
ALTER TABLE public.config_publications ADD COLUMN commerce_approval_id uuid;
--> statement-breakpoint
ALTER TABLE public.config_publications ADD CONSTRAINT config_publications_commerce_approval_id_unique
  UNIQUE (commerce_approval_id);
--> statement-breakpoint
ALTER TABLE public.config_publications ADD CONSTRAINT publication_commerce_approval
  FOREIGN KEY (environment, commerce_approval_id) REFERENCES public.release_approvals(environment, id);
--> statement-breakpoint
-- Preserve historical approvals for their originating routes. Only the trusted
-- identity-side writer can set provenance for future catalog authorizations.
ALTER TABLE public.release_approvals ADD COLUMN authority_issued_at timestamptz;
--> statement-breakpoint
REVOKE INSERT ON public.release_approvals FROM resume_governance_runtime;
--> statement-breakpoint
REVOKE UPDATE (account_id, version, assigned_at) ON public.release_owner_designations FROM resume_governance_runtime;
--> statement-breakpoint
REVOKE UPDATE (publication_id) ON public.active_config_publications FROM resume_governance_runtime;
--> statement-breakpoint
GRANT USAGE ON SCHEMA governance_access TO resume_identity_runtime;
--> statement-breakpoint
CREATE FUNCTION governance_access.guard_release_authority_audit() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.action_kind IN ('commerce.approve', 'governance.owner.transfer')
    AND current_user <> pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = TG_RELID)) THEN
    RAISE EXCEPTION 'Release authority audit requires the trusted identity writer' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.guard_release_authority_audit() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER release_authority_audit BEFORE INSERT ON public.operator_actions
  FOR EACH ROW EXECUTE FUNCTION governance_access.guard_release_authority_audit();
--> statement-breakpoint
CREATE FUNCTION governance_access.record_commerce_approval(
  env public.governance_environment, deployment text, issuer text, subject text, actor uuid,
  expected_publication uuid, expected_designation integer, approval_purpose text, evidence_digest text,
  request uuid, request_digest text, reason text
) RETURNS TABLE (audit_id uuid, target_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  approval_id uuid;
  approved_catalog uuid;
  issued_at timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('resume-studio:configuration:' || env::text, 0));
  IF pg_has_role(session_user, 'resume_governance_runtime', 'MEMBER')
    OR commerce_access.is_authorized_deployment(env, deployment) IS NOT TRUE OR NOT EXISTS (
    SELECT FROM identity_access.resolve_clerk_identity(issuer, subject) i
    WHERE i.outcome = 'verified' AND i.account_id = actor
  ) THEN
    RAISE EXCEPTION 'Approval requires verified release authority' USING ERRCODE = '42501';
  END IF;
  SELECT p.catalog_id INTO approved_catalog FROM public.config_publications p
    JOIN public.active_config_publications a ON a.environment = p.environment AND a.publication_id = p.id
    JOIN public.release_owner_designations d ON d.environment = p.environment AND d.account_id = actor
      AND d.version = expected_designation
    WHERE p.environment = env AND p.id = expected_publication;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Release approval does not bind current authority' USING ERRCODE = '42501';
  END IF;
  issued_at := clock_timestamp();
  INSERT INTO public.release_approvals (environment, deployment_id, signer_account_id, designation_version,
    publication_id, catalog_id, purpose, target_evidence_digest, approved_at, authority_issued_at)
  VALUES (env, deployment, actor, expected_designation, expected_publication,
    approved_catalog, approval_purpose, evidence_digest, issued_at, issued_at)
  RETURNING id INTO approval_id;
  RETURN QUERY INSERT INTO public.operator_actions AS action (environment, actor_id, action_kind, target_id,
    request_id, request_digest, reason, change_summary, result_code)
  VALUES (env, actor, 'commerce.approve', approval_id, request, record_commerce_approval.request_digest,
    record_commerce_approval.reason, jsonb_build_object('purpose', approval_purpose), 'committed')
  RETURNING action.id, action.target_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.record_commerce_approval(public.governance_environment, text, text, text, uuid, uuid, integer, text, text, uuid, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION governance_access.record_commerce_approval(public.governance_environment, text, text, text, uuid, uuid, integer, text, text, uuid, text, text) TO resume_identity_runtime;
--> statement-breakpoint
CREATE FUNCTION governance_access.record_owner_transfer(
  env public.governance_environment, deployment text, issuer text, subject text, actor uuid,
  outgoing uuid, incoming uuid, designation_version integer, policy_version text,
  request uuid, request_digest text, reason text
) RETURNS TABLE (audit_id uuid, target_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('resume-studio:configuration:' || env::text, 0));
  IF env NOT IN ('test', 'development') OR pg_has_role(session_user, 'resume_governance_runtime', 'MEMBER')
    OR NOT EXISTS (
    SELECT FROM identity_access.resolve_clerk_identity(issuer, subject) i
    WHERE i.outcome = 'verified' AND i.account_id = actor
  ) OR NOT EXISTS (SELECT FROM governance_access.active_accounts(issuer, ARRAY[incoming]))
    OR (EXISTS (SELECT FROM public.active_config_publications a WHERE a.environment = env)
    AND (commerce_access.is_authorized_deployment(env, deployment) IS NOT TRUE
      OR NOT EXISTS (
        SELECT FROM public.governance_founder_eligibility f
        WHERE f.environment = env AND f.deployment_id = deployment AND f.account_id = actor
          AND f.revoked_at IS NULL AND (f.expires_at IS NULL OR f.expires_at > clock_timestamp())
      ) OR NOT EXISTS (
        SELECT FROM public.governance_founder_eligibility f
        WHERE f.environment = env AND f.deployment_id = deployment AND f.account_id = incoming
          AND f.revoked_at IS NULL AND (f.expires_at IS NULL OR f.expires_at > clock_timestamp())
      ))) THEN
    RAISE EXCEPTION 'Transfer requires verified founder authority' USING ERRCODE = '42501';
  END IF;

  UPDATE public.release_owner_designations d
    SET account_id = incoming, version = d.version + 1, assigned_at = clock_timestamp()
    WHERE d.environment = env AND d.account_id = outgoing AND d.version = designation_version;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Release owner changed' USING ERRCODE = '40001';
  END IF;
  RETURN QUERY INSERT INTO public.operator_actions AS action (environment, actor_id, action_kind, target_id,
    request_id, request_digest, reason, change_summary, result_code)
  VALUES (env, actor, 'governance.owner.transfer', incoming, request, record_owner_transfer.request_digest,
    record_owner_transfer.reason, jsonb_build_object('outgoingId', outgoing, 'incomingId', incoming,
      'priorDesignationVersion', designation_version, 'designationVersion', designation_version + 1,
      'policyVersion', policy_version), 'committed')
  RETURNING action.id, action.target_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.record_owner_transfer(public.governance_environment, text, text, text, uuid, uuid, uuid, integer, text, uuid, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION governance_access.record_owner_transfer(public.governance_environment, text, text, text, uuid, uuid, uuid, integer, text, uuid, text, text) TO resume_identity_runtime;
--> statement-breakpoint
CREATE FUNCTION governance_access.activate_next_publication(env public.governance_environment,
  previous_publication uuid, next_publication uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('resume-studio:configuration:' || env::text, 0));
  UPDATE public.active_config_publications a SET publication_id = next_publication
  FROM public.config_publications prev, public.config_publications next
  WHERE env IN ('test', 'development') AND a.environment = env
    AND a.publication_id = previous_publication AND prev.environment = env AND prev.id = a.publication_id
    AND next.environment = env AND next.id = next_publication
    AND next.prior_id = prev.id AND next.version = prev.version + 1;
  RETURN FOUND;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.activate_next_publication(public.governance_environment, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION governance_access.activate_next_publication(public.governance_environment, uuid, uuid) TO resume_governance_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_access.reject_catalog_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Catalog prices are frozen with the published catalog' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.reject_catalog_mutation() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION commerce_access.guard_catalog_price_insert() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  route record;
BEGIN
  SELECT v.environment, v.charge_currency, v.supported_markets, c.environment AS catalog_environment
    INTO route
    FROM public.settlement_route_versions v
    JOIN public.catalog_versions c ON c.id = NEW.catalog_version_id
    WHERE v.id = NEW.route_version_id;
  IF NOT FOUND
    OR route.environment IS DISTINCT FROM route.catalog_environment
    OR NEW.market IS NULL OR NOT (NEW.market = ANY (SELECT jsonb_array_elements_text(route.supported_markets)))
    OR NEW.currency IS DISTINCT FROM route.charge_currency THEN
    RAISE EXCEPTION 'Catalog price must match the referenced route market, currency and environment' USING ERRCODE = '23514';
  END IF;
  -- The owner publication trigger freezes the first reference only. Even an
  -- owner issuing direct DML cannot append to an already published catalog.
  IF pg_trigger_depth() = 1 AND EXISTS (
    SELECT FROM public.config_publications p
    WHERE p.environment = route.catalog_environment AND p.catalog_id = NEW.catalog_version_id
  ) THEN
    RAISE EXCEPTION 'Published catalogs are frozen' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(NEW.purchased_terms) IS DISTINCT FROM 'object'
    OR (NEW.purchased_terms - ARRAY['durationDays', 'allowances', 'refundTermsRef', 'expiryTermsRef']) <> '{}'::jsonb
    OR NEW.purchased_terms->'durationDays' IS DISTINCT FROM '30'::jsonb
    OR jsonb_typeof(NEW.purchased_terms->'refundTermsRef') IS DISTINCT FROM 'string'
    OR jsonb_typeof(NEW.purchased_terms->'expiryTermsRef') IS DISTINCT FROM 'string'
    OR jsonb_typeof(NEW.purchased_terms->'allowances') IS DISTINCT FROM 'object'
    OR ((NEW.purchased_terms->'allowances') - ARRAY['allowancesSchemaVersion', 'units']) <> '{}'::jsonb
    OR NEW.purchased_terms->'allowances'->'allowancesSchemaVersion' IS DISTINCT FROM '1'::jsonb
    OR jsonb_typeof(NEW.purchased_terms->'allowances'->'units') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Invalid purchased allowance snapshot' USING ERRCODE = '23514';
  END IF;
  IF jsonb_array_length(NEW.purchased_terms->'allowances'->'units') <> 3
    OR (SELECT count(DISTINCT unit.value->>'unit')
        FROM jsonb_array_elements(NEW.purchased_terms->'allowances'->'units') unit(value)) <> 3
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(NEW.purchased_terms->'allowances'->'units') unit(value)
      WHERE jsonb_typeof(unit.value) IS DISTINCT FROM 'object'
        OR (unit.value - ARRAY['unit', 'definitionVersion', 'included']) <> '{}'::jsonb
        OR coalesce(unit.value->>'unit', '') NOT IN
          ('ai.completions.budget', 'exports.document.credits', 'assessments.runs')
        OR unit.value->'definitionVersion' IS DISTINCT FROM '1'::jsonb
        OR jsonb_typeof(unit.value->'included') IS DISTINCT FROM 'number'
        OR NOT CASE WHEN unit.value->>'included' ~ '^[1-9][0-9]{0,15}$'
          THEN (unit.value->>'included')::numeric <= 9007199254740991 ELSE false END
    ) THEN
    RAISE EXCEPTION 'Purchased allowance units must resolve to versioned registry definitions' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.guard_catalog_price_insert() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER catalog_prices_verified_route BEFORE INSERT ON public.catalog_prices
  FOR EACH ROW EXECUTE FUNCTION commerce_access.guard_catalog_price_insert();
--> statement-breakpoint
CREATE TRIGGER catalog_prices_no_update_delete BEFORE UPDATE OR DELETE ON public.catalog_prices
  FOR EACH ROW EXECUTE FUNCTION commerce_access.reject_catalog_mutation();
--> statement-breakpoint
CREATE TRIGGER catalog_prices_no_truncate BEFORE TRUNCATE ON public.catalog_prices
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.reject_catalog_mutation();
--> statement-breakpoint
-- Match the approved RS-003 canonical JSON encoding for release approval digests.
CREATE FUNCTION commerce_access.canonical_publication_json(value jsonb) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE jsonb_typeof(value)
    WHEN 'object' THEN '{' || coalesce((SELECT string_agg(to_jsonb(e.key)::text || ':' ||
      commerce_access.canonical_publication_json(e.value), ',' ORDER BY e.key COLLATE "C")
      FROM jsonb_each(value) e), '') || '}'
    WHEN 'array' THEN '[' || coalesce((SELECT string_agg(commerce_access.canonical_publication_json(e.value),
      ',' ORDER BY e.ordinality) FROM jsonb_array_elements(value) WITH ORDINALITY e), '') || ']'
    ELSE value::text
  END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.canonical_publication_json(jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION commerce_access.commerce_policy_content(settings jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(settings->'commerce') = 'object' THEN
    CASE WHEN jsonb_typeof(settings->'commerce'->'offers') = 'object'
      THEN jsonb_set((settings->'commerce') - 'version', '{offers}', (settings->'commerce'->'offers') - 'version')
      ELSE (settings->'commerce') - 'version' END
  END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.commerce_policy_content(jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION commerce_access.offer_allowed_by_legal(legal jsonb, offer jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT (
    jsonb_typeof(legal #> '{contractual,documents,refund-pass-terms,version}') = 'string'
    AND offer->'refundTermsRef' = legal #> '{contractual,documents,refund-pass-terms,version}'
    AND offer->'expiryTermsRef' = legal #> '{contractual,documents,refund-pass-terms,version}'
    AND policy_access.scope_allows(legal #> '{contractual,acceptanceScope,offerScope}',
      'all-active', 'offerIds', offer->>'offerId')
  ) IS TRUE
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.offer_allowed_by_legal(jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION commerce_access.freeze_publication_catalog() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  next_settings jsonb;
  previous_settings jsonb;
  previous_catalog uuid;
  previous_commerce jsonb;
  next_commerce jsonb;
  reconciliation_refs jsonb;
  expected_digest text;
  entry jsonb;
BEGIN
  SELECT s.settings INTO STRICT next_settings FROM public.settings_versions s
    WHERE s.environment = NEW.environment AND s.id = NEW.settings_id;
  SELECT p.catalog_id, s.settings INTO previous_catalog, previous_settings
    FROM public.config_publications p
    JOIN public.settings_versions s ON s.environment = p.environment AND s.id = p.settings_id
    WHERE p.environment = NEW.environment AND p.id = NEW.prior_id;
  previous_commerce := commerce_access.commerce_policy_content(previous_settings);
  next_commerce := commerce_access.commerce_policy_content(next_settings);

  IF NEW.catalog_id = previous_catalog THEN
    IF (next_commerce->'offers') IS DISTINCT FROM (previous_commerce->'offers') THEN
      RAISE EXCEPTION 'Changing offers requires a fresh catalog publication' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
  END IF;
  IF next_commerce->'offers' IS NULL AND previous_commerce->'offers' IS NULL THEN
    RETURN NULL;
  END IF;

  -- This trigger has no runtime EXECUTE grant. It derives price rows from the
  -- immutable publication, and only accepts the committed owner approval bound
  -- to the superseded publication and the exact target policy/reconciliations.
  SELECT coalesce(jsonb_object_agg(t.source_route_version_id::text, t.outgoing_reconciliation_id), '{}'::jsonb)
    INTO reconciliation_refs
    FROM public.seller_transitions t
    WHERE t.environment = NEW.environment AND t.cutover_publication_id = NEW.id
      AND t.expected_publication_id = NEW.prior_id AND t.release_approval_id = NEW.commerce_approval_id
      AND t.source_route_version_id IS NOT NULL;
  expected_digest := encode(sha256(convert_to(commerce_access.canonical_publication_json(jsonb_build_object(
    'previous', previous_commerce, 'next', next_commerce, 'reconciliations', reconciliation_refs)), 'UTF8')), 'hex');
  IF NEW.environment NOT IN ('test', 'development')
    OR NOT EXISTS (
      SELECT FROM public.active_config_publications active
      JOIN public.outbox_events o ON o.environment = active.environment AND o.aggregate_id = active.publication_id
        AND o.event_kind = 'configuration.published'
      JOIN public.operator_actions committed ON committed.environment = active.environment AND committed.id = NEW.audit_id
        AND committed.action_kind = 'settings.publish' AND committed.result_code = 'committed'
        AND committed.target_id = NEW.id
      JOIN public.release_approvals a ON a.environment = active.environment AND a.id = NEW.commerce_approval_id
        AND a.purpose = 'commerce-transition' AND a.authority_issued_at IS NOT NULL
        AND a.publication_id = NEW.prior_id AND a.catalog_id = previous_catalog
        AND a.target_evidence_digest = expected_digest
      JOIN public.release_owner_designations d ON d.environment = a.environment AND d.account_id = a.signer_account_id
        AND d.version = a.designation_version
      JOIN public.operator_actions approved ON approved.environment = a.environment AND approved.target_id = a.id
        AND approved.actor_id = a.signer_account_id AND approved.action_kind = 'commerce.approve'
        AND approved.result_code = 'committed'
      WHERE active.environment = NEW.environment AND active.publication_id = NEW.id
        AND commerce_access.is_authorized_deployment(a.environment, a.deployment_id)
    )
    OR EXISTS (SELECT FROM public.config_publications p
      WHERE p.environment = NEW.environment AND p.catalog_id = NEW.catalog_id AND p.id <> NEW.id)
    OR EXISTS (SELECT FROM public.catalog_prices cp WHERE cp.catalog_version_id = NEW.catalog_id) THEN
    RAISE EXCEPTION 'Catalog freezing requires an authorized fresh publication' USING ERRCODE = '42501';
  END IF;

  IF next_commerce->'offers' IS NULL THEN
    RETURN NULL;
  END IF;
  IF jsonb_typeof(next_commerce->'offers'->'offers') IS DISTINCT FROM 'array'
    OR jsonb_array_length(next_commerce->'offers'->'offers') NOT BETWEEN 1 AND 64 THEN
    RAISE EXCEPTION 'Invalid published offer set' USING ERRCODE = '23514';
  END IF;
  FOR entry IN SELECT value FROM jsonb_array_elements(next_commerce->'offers'->'offers') LOOP
    IF commerce_access.offer_allowed_by_legal(next_settings->'legal', entry) IS NOT TRUE
      OR jsonb_typeof(entry->'amountMinor') IS DISTINCT FROM 'number'
      OR NOT (CASE WHEN entry->>'amountMinor' ~ '^[1-9][0-9]{0,15}$'
        THEN (entry->>'amountMinor')::numeric <= 9007199254740991 ELSE false END)
      OR length(entry->>'currency') IS DISTINCT FROM 3 THEN
      RAISE EXCEPTION 'Invalid published offer binding' USING ERRCODE = '23514';
    END IF;
    INSERT INTO public.catalog_prices (catalog_version_id, route_version_id, sku, market, currency,
      amount_minor, purchased_terms, provider_price_ref)
    VALUES (NEW.catalog_id, (entry->>'routeVersionId')::uuid, entry->>'offerId', entry->>'market', entry->>'currency',
      (entry->>'amountMinor')::bigint, jsonb_build_object('durationDays', entry->'durationDays',
        'allowances', entry->'allowances', 'refundTermsRef', entry->'refundTermsRef', 'expiryTermsRef', entry->'expiryTermsRef'),
      entry->>'providerPriceRef');
  END LOOP;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.freeze_publication_catalog() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER freeze_publication_catalog AFTER INSERT ON public.config_publications
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_access.freeze_publication_catalog();
--> statement-breakpoint
CREATE FUNCTION commerce_access.guard_checkout_pins() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Checkouts are permanent purchase records' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- Checkouts are populated only by the Gate 1 admission entry point (Topic 12.1 §3 item 2).
    IF current_setting('resume_studio.commerce_checkout_insert', true) IS DISTINCT FROM 'on' THEN
      RAISE EXCEPTION 'Checkouts are written only by commerce_access.admit_checkout' USING ERRCODE = '42501';
    END IF;
    IF NEW.state IS DISTINCT FROM 'pending' OR NEW.provider_checkout_ref IS NOT NULL THEN
      RAISE EXCEPTION 'Checkouts start in the baseline pending state before dispatch' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE: the immutable purchase pins and Gate 1 evidence are frozen at insert; only the
  -- dispatch-owned columns (state, provider checkout reference, quote window, updated_at)
  -- may move, and their state machine belongs to Topics 12.3/6.6.
  IF OLD.id IS DISTINCT FROM NEW.id
    OR OLD.account_id IS DISTINCT FROM NEW.account_id
    OR OLD.catalog_price_id IS DISTINCT FROM NEW.catalog_price_id
    OR OLD.route_version_id IS DISTINCT FROM NEW.route_version_id
    OR OLD.request_id IS DISTINCT FROM NEW.request_id
    OR OLD.merchant_account_id IS DISTINCT FROM NEW.merchant_account_id
    OR OLD.quoted_amount_minor IS DISTINCT FROM NEW.quoted_amount_minor
    OR OLD.quoted_currency IS DISTINCT FROM NEW.quoted_currency
    OR OLD.created_at IS DISTINCT FROM NEW.created_at
    OR OLD.acceptance_id IS DISTINCT FROM NEW.acceptance_id
    OR OLD.policy_publication_id IS DISTINCT FROM NEW.policy_publication_id
    OR OLD.accepted_contractual_version IS DISTINCT FROM NEW.accepted_contractual_version
    OR OLD.accepted_material_version IS DISTINCT FROM NEW.accepted_material_version
    OR OLD.accepted_bundle_digest IS DISTINCT FROM NEW.accepted_bundle_digest
    OR OLD.accepted_document_versions IS DISTINCT FROM NEW.accepted_document_versions
    OR OLD.accepted_notice_version IS DISTINCT FROM NEW.accepted_notice_version
    OR OLD.catalog_id IS DISTINCT FROM NEW.catalog_id THEN
    RAISE EXCEPTION 'Checkout purchase pins and Gate 1 evidence are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.guard_checkout_pins() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION commerce_access.reject_checkout_removal() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Checkouts are permanent purchase records' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.reject_checkout_removal() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER checkouts_guarded_pins BEFORE INSERT OR UPDATE OR DELETE ON public.checkouts
  FOR EACH ROW EXECUTE FUNCTION commerce_access.guard_checkout_pins();
--> statement-breakpoint
CREATE TRIGGER checkouts_no_truncate BEFORE TRUNCATE ON public.checkouts
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.reject_checkout_removal();
--> statement-breakpoint
CREATE FUNCTION commerce_access.reject_commerce_record_removal() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Payments are permanent billing records' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.reject_commerce_record_removal() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER payments_no_delete BEFORE DELETE ON public.payments
  FOR EACH ROW EXECUTE FUNCTION commerce_access.reject_commerce_record_removal();
--> statement-breakpoint
CREATE TRIGGER payments_no_truncate BEFORE TRUNCATE ON public.payments
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.reject_commerce_record_removal();
--> statement-breakpoint
CREATE FUNCTION commerce_access.guard_payment_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Payment identity and purchase linkage are frozen at insert (Topic 12.1 §3 item 3):
  -- a payment can never be reparented to another checkout, account or originating
  -- merchant, and its settled zero-tax purchase amounts stay exactly as recorded.
  IF OLD.id IS DISTINCT FROM NEW.id
    OR OLD.checkout_id IS DISTINCT FROM NEW.checkout_id
    OR OLD.account_id IS DISTINCT FROM NEW.account_id
    OR OLD.merchant_account_id IS DISTINCT FROM NEW.merchant_account_id
    OR OLD.provider_transaction_ref IS DISTINCT FROM NEW.provider_transaction_ref
    OR OLD.currency IS DISTINCT FROM NEW.currency
    OR OLD.subtotal_minor IS DISTINCT FROM NEW.subtotal_minor
    OR OLD.tax_minor IS DISTINCT FROM NEW.tax_minor
    OR OLD.total_minor IS DISTINCT FROM NEW.total_minor
    OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN
    RAISE EXCEPTION 'Payment identity and purchase linkage are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.guard_payment_identity() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER payments_guarded_identity BEFORE UPDATE ON public.payments
  FOR EACH ROW EXECUTE FUNCTION commerce_access.guard_payment_identity();
--> statement-breakpoint
CREATE FUNCTION commerce_access.grant_history_matches(bound_grant uuid, bound_state text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT count(*) FILTER (WHERE e.event_type = 'granted') = 1
    AND count(*) FILTER (WHERE e.event_type = 'revoked') - count(*) FILTER (WHERE e.event_type = 'restored')
      = CASE bound_state WHEN 'granted' THEN 0 WHEN 'revoked' THEN 1 END
  FROM public.access_grant_events e WHERE e.grant_id = bound_grant
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.grant_history_matches(uuid, text) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION commerce_access.guard_grant_lifecycle() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Access grants are permanent entitlement records' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state IS DISTINCT FROM 'granted' OR NEW.revoked_at IS NOT NULL OR NEW.revoke_reason IS NOT NULL THEN
      RAISE EXCEPTION 'Access grants are created only in the granted state' USING ERRCODE = '23514';
    END IF;
    IF current_setting('resume_studio.commerce_grant_transition', true) IS DISTINCT FROM 'insert:' || NEW.id::text THEN
      RAISE EXCEPTION 'Access grants are written only by commerce_access.activate_pass' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF current_setting('resume_studio.commerce_grant_transition', true) IS DISTINCT FROM 'update:' || OLD.id::text THEN
    RAISE EXCEPTION 'Access grant transitions run only through the restricted commerce functions' USING ERRCODE = '42501';
  END IF;
  IF OLD.id IS DISTINCT FROM NEW.id
    OR OLD.account_id IS DISTINCT FROM NEW.account_id
    OR OLD.payment_id IS DISTINCT FROM NEW.payment_id
    OR OLD.starts_at IS DISTINCT FROM NEW.starts_at
    OR OLD.ends_at IS DISTINCT FROM NEW.ends_at
    OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN
    RAISE EXCEPTION 'Access grant identity and purchase window are immutable' USING ERRCODE = '23514';
  END IF;
  IF commerce_access.grant_history_matches(OLD.id, NEW.state) IS NOT TRUE THEN
    RAISE EXCEPTION 'Pass transition requires matching ledger evidence before changing state' USING ERRCODE = '23514';
  END IF;
  IF OLD.state = 'granted' AND NEW.state = 'revoked' THEN
    IF OLD.revoked_at IS NOT NULL OR OLD.revoke_reason IS NOT NULL
      OR NEW.revoked_at IS NULL OR NEW.revoke_reason IS NULL THEN
      RAISE EXCEPTION 'Invalid revocation transition' USING ERRCODE = '23514';
    END IF;
  ELSIF OLD.state = 'revoked' AND NEW.state = 'granted' THEN
    IF OLD.revoked_at IS NULL OR OLD.revoke_reason IS NULL
      OR NEW.revoked_at IS NOT NULL OR NEW.revoke_reason IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid restoration transition' USING ERRCODE = '23514';
    END IF;
  ELSE
    RAISE EXCEPTION 'Only granted to revoked and revoked to granted (restored) transitions are permitted' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.guard_grant_lifecycle() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION commerce_access.reject_grant_removal() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Access grants are permanent entitlement records' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.reject_grant_removal() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER access_grants_guarded_lifecycle BEFORE INSERT OR UPDATE OR DELETE ON public.access_grants
  FOR EACH ROW EXECUTE FUNCTION commerce_access.guard_grant_lifecycle();
--> statement-breakpoint
CREATE TRIGGER access_grants_no_truncate BEFORE TRUNCATE ON public.access_grants
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.reject_grant_removal();
--> statement-breakpoint
CREATE FUNCTION commerce_access.guard_grant_ledger() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  grant_row record;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Access grant evidence is append-only' USING ERRCODE = '42501';
  END IF;
  IF current_setting('resume_studio.commerce_ledger_insert', true) IS DISTINCT FROM NEW.grant_id::text THEN
    RAISE EXCEPTION 'Access grant evidence is written only by the restricted transition functions' USING ERRCODE = '42501';
  END IF;
  SELECT g.payment_id, g.state INTO grant_row
    FROM public.access_grants g
    WHERE g.id = NEW.grant_id AND g.account_id = NEW.account_id FOR NO KEY UPDATE;
  IF NOT FOUND OR grant_row.payment_id IS DISTINCT FROM NEW.payment_id THEN
    RAISE EXCEPTION 'Access grant evidence must match the grant, account and payment provenance' USING ERRCODE = '42501';
  END IF;
  IF (NEW.event_type = 'granted' AND grant_row.state = 'granted' AND NEW.authority = 'settlement'
        AND NOT EXISTS (SELECT FROM public.access_grant_events e WHERE e.grant_id = NEW.grant_id))
    OR (NEW.event_type = 'revoked' AND grant_row.state = 'granted' AND NEW.authority IN ('refund', 'dispute')
        AND commerce_access.grant_history_matches(NEW.grant_id, 'granted'))
    OR (NEW.event_type = 'restored' AND grant_row.state = 'revoked' AND NEW.authority IN ('refund', 'dispute')
        AND commerce_access.grant_history_matches(NEW.grant_id, 'revoked')) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Ledger event requires a matching pass transition' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.guard_grant_ledger() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER access_grant_events_append_only BEFORE INSERT OR UPDATE OR DELETE ON public.access_grant_events
  FOR EACH ROW EXECUTE FUNCTION commerce_access.guard_grant_ledger();
--> statement-breakpoint
CREATE FUNCTION commerce_access.reject_grant_ledger_truncation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Access grant evidence is append-only' USING ERRCODE = '42501';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.reject_grant_ledger_truncation() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER access_grant_events_no_truncate BEFORE TRUNCATE ON public.access_grant_events
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.reject_grant_ledger_truncation();
--> statement-breakpoint
CREATE FUNCTION commerce_access.require_grant_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  grant_key uuid;
BEGIN
  IF TG_TABLE_NAME = 'access_grant_events' THEN
    grant_key := NEW.grant_id;
  ELSE
    grant_key := NEW.id;
  END IF;
  IF NOT EXISTS (SELECT FROM public.access_grants g WHERE g.id = grant_key
    AND commerce_access.grant_history_matches(g.id, g.state) IS TRUE) THEN
    RAISE EXCEPTION 'Pass transition requires matching ledger evidence in the same transaction' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.require_grant_history() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER access_grants_require_evidence AFTER INSERT OR UPDATE ON public.access_grants
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_access.require_grant_history();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER access_grant_events_require_state AFTER INSERT ON public.access_grant_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_access.require_grant_history();
--> statement-breakpoint
CREATE FUNCTION commerce_access.is_authorized_deployment(
  bound_environment public.governance_environment, bound_deployment text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.config_bootstrap_approvals approval
    INNER JOIN public.config_publications initial
      ON initial.environment = approval.environment
      AND initial.audit_id = approval.consumed_audit_id AND initial.version = 1
    INNER JOIN public.operator_actions audit
      ON audit.environment = initial.environment AND audit.id = initial.audit_id
    WHERE bound_environment IN ('test', 'development')
      AND approval.environment = bound_environment
      AND approval.deployment_id = bound_deployment
      AND approval.revoked_at IS NULL
      AND audit.action_kind = 'bootstrap'
  )
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.is_authorized_deployment(public.governance_environment, text) FROM PUBLIC;
--> statement-breakpoint
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['resume_governance_bootstrap', 'resume_governance_runtime',
    'resume_identity_runtime', 'resume_privacy_runtime', 'resume_eligibility_runtime',
    'resume_policy_runtime', 'resume_commerce_runtime']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION commerce_access.is_authorized_deployment(public.governance_environment, text) FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.active_offer_matches(
  bound_environment public.governance_environment,
  bound_price_id uuid
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  WITH published AS (
    SELECT p.catalog_id, s.settings
    FROM public.active_config_publications acp
    JOIN public.config_publications p ON p.environment = acp.environment AND p.id = acp.publication_id
    JOIN public.settings_versions s ON s.environment = p.environment AND s.id = p.settings_id
    WHERE acp.environment = $1
  ), bound_offers AS (
    SELECT cp.id, commerce_access.offer_allowed_by_legal(p.settings->'legal', offer.value)
      AND EXISTS (
        SELECT FROM jsonb_array_elements(p.settings->'commerce'->'routes') route(value)
        WHERE route.value->'routeVersionId' = offer.value->'routeVersionId'
          AND route.value->'chargeCurrency' = offer.value->'currency'
          AND (route.value->'supportedMarkets') @> jsonb_build_array(offer.value->'market')
      ) AS qualified
    FROM published p
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(p.settings->'commerce'->'offers'->'offers') = 'array'
        THEN p.settings->'commerce'->'offers'->'offers' ELSE '[]'::jsonb END
    ) offer(value)
    LEFT JOIN public.catalog_prices cp ON cp.catalog_version_id = p.catalog_id
      AND offer.value->'offerId' = to_jsonb(cp.sku)
      AND offer.value->'market' = to_jsonb(cp.market)
      AND offer.value->'currency' = to_jsonb(cp.currency)
      AND offer.value->'routeVersionId' = to_jsonb(cp.route_version_id)
      AND offer.value->'amountMinor' = to_jsonb(cp.amount_minor)
      AND offer.value->'providerPriceRef' = to_jsonb(cp.provider_price_ref)
      AND jsonb_build_object(
        'durationDays', offer.value->'durationDays', 'allowances', offer.value->'allowances',
        'refundTermsRef', offer.value->'refundTermsRef', 'expiryTermsRef', offer.value->'expiryTermsRef'
      ) = cp.purchased_terms
  )
  SELECT coalesce(bool_or(id = $2), false)
    AND count(*) BETWEEN 1 AND 64
    AND bool_and(id IS NOT NULL AND qualified IS TRUE)
    AND count(DISTINCT id) = count(*)
    AND count(*) = (SELECT count(*) FROM published p
      JOIN public.catalog_prices cp ON cp.catalog_version_id = p.catalog_id)
  FROM bound_offers
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.active_offer_matches(public.governance_environment, uuid) FROM PUBLIC;
--> statement-breakpoint
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['resume_governance_bootstrap', 'resume_governance_runtime',
    'resume_identity_runtime', 'resume_privacy_runtime', 'resume_eligibility_runtime',
    'resume_policy_runtime', 'resume_commerce_runtime']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION commerce_access.active_offer_matches(public.governance_environment, uuid) FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.resolve_catalog_price(
  environment public.governance_environment,
  deployment text,
  issuer text,
  max_session_age_ms bigint,
  activity_qualified boolean,
  token_lifetime_ms bigint,
  subject text,
  market text,
  sku text,
  currency char(3),
  requested_account_id uuid
) RETURNS TABLE (
  outcome text,
  price_id uuid,
  route_version_id uuid,
  merchant_account_id uuid,
  publication_version integer,
  amount_minor bigint,
  currency_code char(3),
  purchased_terms jsonb,
  provider_price_ref text
)
LANGUAGE plpgsql SECURITY DEFINER
-- The eleven-argument interface pins the GPT-6.2 contract parameter names (environment,
-- issuer, subject, market, sku, currency), which collide with query column names. No
-- superuser-only plpgsql.variable_conflict setting is used: every colliding parameter
-- reference is qualified with the function name, so unqualified references stay
-- unambiguous and ambiguity errors are preserved (PostgreSQL §42.10.2).
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  resolved_account uuid;
  active_route jsonb;
  active_publication_version integer;
  active_route_version text;
  active_route_merchant text;
  price record;
BEGIN
  IF environment IS NULL OR environment NOT IN ('test', 'development')
    OR deployment IS NULL OR btrim(deployment) = ''
    OR issuer IS NULL OR btrim(issuer) = ''
    OR subject IS NULL OR btrim(subject) = ''
    OR requested_account_id IS NULL
    OR market IS NULL OR char_length(market) NOT BETWEEN 2 AND 32
    OR market !~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'
    OR sku IS NULL OR sku !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR currency IS NULL OR currency !~ '^[A-Z]{3}$' THEN
    RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::integer,
      NULL::bigint, NULL::char(3), NULL::jsonb, NULL::text;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:configuration:' || environment::text, 0));

  SELECT a.id INTO resolved_account
    FROM public.auth_identities i
    INNER JOIN public.accounts a ON a.id = i.account_id AND a.state = 'active' AND a.deleted_at IS NULL
    WHERE i.provider = 'clerk' AND i.issuer = resolve_catalog_price.issuer
      AND i.subject = resolve_catalog_price.subject AND i.revoked_at IS NULL;
  IF resolved_account IS NULL OR resolved_account IS DISTINCT FROM requested_account_id
    OR NOT commerce_access.is_authorized_deployment(environment, deployment) THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::integer,
      NULL::bigint, NULL::char(3), NULL::jsonb, NULL::text;
    RETURN;
  END IF;

  SELECT resolved.route, resolved.publication_version INTO active_route, active_publication_version
    FROM commerce_access.resolve_active_route(environment, deployment, issuer, max_session_age_ms,
      activity_qualified, token_lifetime_ms, market, currency) resolved;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'offer_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::integer,
      NULL::bigint, NULL::char(3), NULL::jsonb, NULL::text;
    RETURN;
  END IF;
  active_route_version := active_route->>'routeVersionId';
  active_route_merchant := active_route->>'merchantAccountId';

  SELECT cp.id AS price_id, cp.route_version_id, cp.amount_minor, cp.currency AS price_currency,
      cp.purchased_terms, cp.provider_price_ref
    INTO price
    FROM public.active_config_publications acp
    INNER JOIN public.config_publications p ON p.environment = acp.environment AND p.id = acp.publication_id
    INNER JOIN public.catalog_prices cp ON cp.catalog_version_id = p.catalog_id
      AND cp.sku = resolve_catalog_price.sku AND cp.market = resolve_catalog_price.market
      AND cp.currency = resolve_catalog_price.currency
    WHERE acp.environment = resolve_catalog_price.environment AND cp.route_version_id::text = active_route_version;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'offer_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::integer,
      NULL::bigint, NULL::char(3), NULL::jsonb, NULL::text;
    RETURN;
  END IF;

  -- The frozen row must still be the exact published offer in the active publication
  -- (Topic 12.1 §2.2): amount, currency, route and purchased terms are re-validated
  -- against the active offers payload, never trusted from the frozen row alone.
  IF NOT commerce_access.active_offer_matches(resolve_catalog_price.environment, price.price_id) THEN
    RETURN QUERY SELECT 'offer_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::integer,
      NULL::bigint, NULL::char(3), NULL::jsonb, NULL::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.access_grants g
    WHERE g.account_id = resolved_account AND g.state = 'granted'
      AND g.starts_at <= clock_timestamp() AND clock_timestamp() < g.ends_at
  ) THEN
    RETURN QUERY SELECT 'active_pass'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::integer,
      NULL::bigint, NULL::char(3), NULL::jsonb, NULL::text;
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.checkouts c
    WHERE c.account_id = resolved_account AND c.catalog_price_id = price.price_id AND c.state = 'pending'
  ) THEN
    RETURN QUERY SELECT 'pending_checkout'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::integer,
      NULL::bigint, NULL::char(3), NULL::jsonb, NULL::text;
    RETURN;
  END IF;

  RETURN QUERY SELECT 'available'::text, price.price_id, price.route_version_id, active_route_merchant::uuid,
    active_publication_version, price.amount_minor, price.price_currency, price.purchased_terms, price.provider_price_ref;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.resolve_catalog_price(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, char, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.resolve_catalog_price(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, char, uuid)
  TO resume_commerce_runtime;
--> statement-breakpoint
CREATE TYPE commerce_access.checkout_admission_result AS (
  outcome text,
  checkout_id uuid,
  account_id uuid,
  merchant_account_id uuid,
  expires_at timestamptz
);
--> statement-breakpoint
REVOKE ALL ON TYPE commerce_access.checkout_admission_result FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON TYPE commerce_access.checkout_admission_result TO resume_commerce_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_access.admit_checkout(
  bound_environment public.governance_environment,
  bound_deployment text,
  bound_issuer text,
  bound_provider_max_session_age_ms bigint,
  bound_provider_activity_qualified boolean,
  bound_provider_token_lifetime_ms bigint,
  bound_subject text,
  requested_market text,
  requested_offer_id text,
  requested_account_id uuid,
  catalog_price_id uuid,
  request_id uuid,
  merchant_account_id uuid,
  quoted_amount_minor bigint,
  quoted_currency char(3),
  quoted_expires_at timestamptz
) RETURNS SETOF commerce_access.checkout_admission_result
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  resolved_account uuid;
  gate_one record;
  gate_one_row record;
  gate_one_rows integer := 0;
  gate_one_rerun record;
  gate_one_rerun_rows integer := 0;
  quote record;
  quote_rerun record;
  active_settings jsonb;
  qual_id text;
  now_ts timestamptz;
  new_checkout_id uuid;
BEGIN
  -- (1) input discipline (Topic 12.1 §1.4.10 step 1).
  IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development')
    OR bound_deployment IS NULL OR btrim(bound_deployment) = ''
    OR bound_issuer IS NULL OR btrim(bound_issuer) = ''
    OR bound_subject IS NULL OR btrim(bound_subject) = ''
    OR requested_account_id IS NULL OR catalog_price_id IS NULL OR request_id IS NULL
    OR admit_checkout.merchant_account_id IS NULL
    OR quoted_amount_minor IS NULL OR quoted_amount_minor <= 0
    OR quoted_currency IS NULL OR quoted_currency !~ '^[A-Z]{3}$'
    OR quoted_expires_at IS NULL
    OR requested_market IS NULL OR char_length(requested_market) NOT BETWEEN 2 AND 32
    OR requested_market !~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'
    OR requested_offer_id IS NULL OR requested_offer_id !~ '^[a-z0-9][a-z0-9.-]{0,63}$' THEN
    RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  IF quoted_expires_at <= clock_timestamp() THEN
    RETURN QUERY SELECT 'offer_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  -- (2) shared #1 configuration advisory lock, the identical key governance writers take exclusively.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:configuration:' || bound_environment::text, 0));

  -- (3) resolve the actor from the verified claim pair; bind the requested account and deployment.
  SELECT a.id INTO resolved_account
    FROM public.auth_identities i
    INNER JOIN public.accounts a ON a.id = i.account_id
    WHERE i.provider = 'clerk' AND i.issuer = bound_issuer AND i.subject = bound_subject
      AND i.revoked_at IS NULL;
  IF resolved_account IS NULL THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  IF resolved_account IS DISTINCT FROM requested_account_id
    OR NOT commerce_access.is_authorized_deployment(bound_environment, bound_deployment) THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  -- (4) exclusive #2 account row lock, acquired before Gate 1 so the verifier's internal
  -- FOR SHARE on the same row is a same-transaction no-op (never an upgrade).
  PERFORM a.id FROM public.accounts a
    WHERE a.id = resolved_account AND a.state = 'active' AND a.deleted_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  -- (5) Match 0009's identity, eligibility and policy locks before taking the
  -- complete qualification union. Gate 1 and the 0011 route verifier re-use
  -- these locks. Only 0011 takes merchant/seller locks, in its canonical order.
  PERFORM i.id FROM public.auth_identities i
    WHERE i.provider = 'clerk' AND i.issuer = bound_issuer AND i.subject = bound_subject
      AND i.account_id = resolved_account AND i.revoked_at IS NULL
    FOR SHARE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:eligibility:' || resolved_account::text, 0));
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:policy:' || resolved_account::text, 0));

  SELECT s.settings INTO active_settings
    FROM public.active_config_publications a
    INNER JOIN public.config_publications p ON p.environment = a.environment AND p.id = a.publication_id
    INNER JOIN public.settings_versions s ON s.environment = p.environment AND s.id = p.settings_id
    WHERE a.environment = admit_checkout.bound_environment;
  IF NOT FOUND OR active_settings IS NULL THEN
    RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  FOR qual_id IN
    SELECT DISTINCT candidate FROM (
      SELECT active_settings->'identity'->>'qualification'
      UNION SELECT active_settings->'legal'->>'qualification'
      UNION SELECT market_row.value->>'qualification'
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(active_settings->'eligibility'->'markets') = 'array'
          THEN active_settings->'eligibility'->'markets' ELSE '[]'::jsonb END) market_row(value)
      UNION SELECT route_row.value->>'qualification'
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(active_settings->'commerce'->'routes') = 'array'
          THEN active_settings->'commerce'->'routes' ELSE '[]'::jsonb END) route_row(value)
    ) candidates(candidate) WHERE candidate IS NOT NULL
    ORDER BY candidate
  LOOP
    PERFORM 1 FROM public.identity_qualifications q
      WHERE q.environment = admit_checkout.bound_environment
        AND q.deployment_id = admit_checkout.bound_deployment AND q.id = qual_id
      FOR SHARE;
    -- Missing referenced rows cannot be locked. Deny before a later reader can
    -- acquire a newly inserted row outside this sorted acquisition.
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'offer_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
      RETURN;
    END IF;
  END LOOP;

  FOR gate_one_row IN
    SELECT * FROM policy_access.verify_purchase_admission(
      bound_environment, bound_deployment, bound_issuer,
      bound_provider_max_session_age_ms, bound_provider_activity_qualified, bound_provider_token_lifetime_ms,
      bound_subject, requested_market, requested_offer_id)
  LOOP
    gate_one_rows := gate_one_rows + 1;
    gate_one := gate_one_row;
  END LOOP;
  IF gate_one_rows <> 1 THEN
    RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  IF gate_one.outcome IS DISTINCT FROM 'admitted' THEN
    RETURN QUERY SELECT coalesce(gate_one.outcome, 'unavailable')::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  IF gate_one.account_id IS DISTINCT FROM resolved_account
    OR gate_one.acceptance_id IS NULL OR gate_one.policy_publication_id IS NULL
    OR gate_one.policy_catalog_id IS NULL OR gate_one.contractual_version IS NULL
    OR gate_one.material_version IS NULL OR gate_one.bundle_digest_sha256 IS NULL
    OR gate_one.document_versions IS NULL OR gate_one.accepted_at IS NULL THEN
    RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  -- (6) authoritative account-wide recheck under the held lock with fresh database time.
  now_ts := clock_timestamp();
  IF EXISTS (
    SELECT 1 FROM public.access_grants g
    WHERE g.account_id = resolved_account AND g.state = 'granted'
      AND g.starts_at <= now_ts AND now_ts < g.ends_at
  ) THEN
    RETURN QUERY SELECT 'active_pass'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.checkouts c
    WHERE c.account_id = resolved_account AND c.state = 'pending'
  ) THEN
    RETURN QUERY SELECT 'pending_checkout'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  -- (7) quote freshness: re-resolve the active catalog under the lock; the frozen row is the
  -- source of the inserted commercial terms, the verifier pins stay acceptance provenance.
  SELECT cp.id AS price_id, cp.route_version_id, cp.sku, cp.market, cp.currency AS price_currency,
      cp.amount_minor, rr.route->>'routeVersionId' AS active_route_version,
      rr.route->>'merchantAccountId' AS active_merchant
    INTO quote
    FROM public.active_config_publications acp
    INNER JOIN public.config_publications p ON p.environment = acp.environment AND p.id = acp.publication_id
    INNER JOIN public.catalog_prices cp ON cp.catalog_version_id = p.catalog_id AND cp.id = catalog_price_id
    CROSS JOIN LATERAL commerce_access.resolve_active_route(bound_environment, bound_deployment, bound_issuer,
      bound_provider_max_session_age_ms, bound_provider_activity_qualified, bound_provider_token_lifetime_ms,
      requested_market, quoted_currency) rr
    WHERE acp.environment = bound_environment;
  IF NOT FOUND
    OR quote.sku IS DISTINCT FROM requested_offer_id
    OR quote.market IS DISTINCT FROM requested_market
    OR quote.price_currency IS DISTINCT FROM quoted_currency
    OR quote.amount_minor IS DISTINCT FROM quoted_amount_minor
    OR quote.route_version_id::text IS DISTINCT FROM quote.active_route_version
    OR quote.active_merchant IS DISTINCT FROM admit_checkout.merchant_account_id::text
    OR NOT commerce_access.active_offer_matches(admit_checkout.bound_environment, catalog_price_id) THEN
    RETURN QUERY SELECT 'offer_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  -- (7b) quote freshness is revalidated after every lock wait and before insertion: an
  -- expired quote denies with the typed outcome and zero insert attempts (§1.4.10 step 9).
  IF quoted_expires_at <= clock_timestamp() THEN
    RETURN QUERY SELECT 'offer_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  -- (8) the checkouts write at #7, with the fresh-quote commercial terms and Gate 1 pins.
  PERFORM set_config('resume_studio.commerce_checkout_insert', 'on', true);
  INSERT INTO public.checkouts (
      id, account_id, catalog_price_id, route_version_id, request_id, merchant_account_id,
      provider_checkout_ref, state, quoted_amount_minor, quoted_currency,
      created_at, expires_at, updated_at,
      acceptance_id, policy_publication_id, accepted_contractual_version, accepted_material_version,
      accepted_bundle_digest, accepted_document_versions, accepted_notice_version, catalog_id)
    VALUES (
      gen_random_uuid(), resolved_account, quote.price_id, quote.route_version_id, request_id,
      admit_checkout.merchant_account_id, NULL, 'pending', quote.amount_minor, quote.price_currency,
      clock_timestamp(), quoted_expires_at, clock_timestamp(),
      gate_one.acceptance_id, gate_one.policy_publication_id, gate_one.contractual_version,
      gate_one.material_version, gate_one.bundle_digest_sha256, gate_one.document_versions,
      gate_one.notice_document_version, gate_one.policy_catalog_id)
    RETURNING id INTO new_checkout_id;

  -- (9) post-write rerun with fresh database time: the verifier, deployment and quote checks
  -- rerun before the function returns; any denial or pin mismatch aborts the whole transaction
  -- so zero checkout rows and no success response survive (Topic 12.1 §1.4.10 step 9).
  IF NOT commerce_access.is_authorized_deployment(bound_environment, bound_deployment)
    OR quoted_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'Checkout admission failed at the commit-boundary recheck' USING ERRCODE = '40001';
  END IF;
  FOR gate_one_row IN
    SELECT * FROM policy_access.verify_purchase_admission(
      bound_environment, bound_deployment, bound_issuer,
      bound_provider_max_session_age_ms, bound_provider_activity_qualified, bound_provider_token_lifetime_ms,
      bound_subject, requested_market, requested_offer_id)
  LOOP
    gate_one_rerun_rows := gate_one_rerun_rows + 1;
    gate_one_rerun := gate_one_row;
  END LOOP;
  IF gate_one_rerun_rows <> 1
    OR gate_one_rerun.outcome IS DISTINCT FROM 'admitted'
    OR gate_one_rerun.account_id IS DISTINCT FROM resolved_account
    OR gate_one_rerun.acceptance_id IS DISTINCT FROM gate_one.acceptance_id
    OR gate_one_rerun.policy_publication_id IS DISTINCT FROM gate_one.policy_publication_id
    OR gate_one_rerun.policy_catalog_id IS DISTINCT FROM gate_one.policy_catalog_id
    OR gate_one_rerun.contractual_version IS DISTINCT FROM gate_one.contractual_version
    OR gate_one_rerun.material_version IS DISTINCT FROM gate_one.material_version
    OR gate_one_rerun.bundle_digest_sha256 IS DISTINCT FROM gate_one.bundle_digest_sha256
    OR gate_one_rerun.document_versions IS DISTINCT FROM gate_one.document_versions
    OR gate_one_rerun.notice_document_version IS DISTINCT FROM gate_one.notice_document_version THEN
    RAISE EXCEPTION 'Checkout admission failed at the commit-boundary recheck' USING ERRCODE = '40001';
  END IF;
  SELECT cp.id AS price_id, cp.route_version_id, cp.sku, cp.market, cp.currency AS price_currency,
      cp.amount_minor, rr.route->>'routeVersionId' AS active_route_version,
      rr.route->>'merchantAccountId' AS active_merchant
    INTO quote_rerun
    FROM public.active_config_publications acp
    INNER JOIN public.config_publications p ON p.environment = acp.environment AND p.id = acp.publication_id
    INNER JOIN public.catalog_prices cp ON cp.catalog_version_id = p.catalog_id AND cp.id = catalog_price_id
    CROSS JOIN LATERAL commerce_access.resolve_active_route(bound_environment, bound_deployment, bound_issuer,
      bound_provider_max_session_age_ms, bound_provider_activity_qualified, bound_provider_token_lifetime_ms,
      requested_market, quoted_currency) rr
    WHERE acp.environment = bound_environment;
  IF NOT FOUND
    OR quote_rerun.sku IS DISTINCT FROM quote.sku
    OR quote_rerun.market IS DISTINCT FROM quote.market
    OR quote_rerun.price_currency IS DISTINCT FROM quote.price_currency
    OR quote_rerun.amount_minor IS DISTINCT FROM quote.amount_minor
    OR quote_rerun.route_version_id IS DISTINCT FROM quote.route_version_id
    OR quote_rerun.active_route_version IS DISTINCT FROM quote.active_route_version
    OR quote_rerun.active_merchant IS DISTINCT FROM quote.active_merchant
    OR NOT commerce_access.active_offer_matches(admit_checkout.bound_environment, catalog_price_id) THEN
    RAISE EXCEPTION 'Checkout admission failed at the commit-boundary recheck' USING ERRCODE = '40001';
  END IF;

  IF NOT commerce_access.is_authorized_deployment(bound_environment, bound_deployment)
    OR quoted_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'Checkout admission failed at the commit-boundary recheck' USING ERRCODE = '40001';
  END IF;
  RETURN QUERY SELECT 'admitted'::text, new_checkout_id, resolved_account, admit_checkout.merchant_account_id, quoted_expires_at;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.admit_checkout(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, uuid, uuid, uuid, uuid, bigint, char, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.admit_checkout(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, uuid, uuid, uuid, uuid, bigint, char, timestamptz)
  TO resume_commerce_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_access.effective_pass(
  bound_environment public.governance_environment,
  bound_deployment text,
  bound_issuer text,
  bound_subject text,
  requested_account_id uuid
) RETURNS TABLE (
  outcome text,
  account_id uuid,
  grant_id uuid,
  starts_at timestamptz,
  ends_at timestamptz,
  purchased_terms jsonb
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  resolved_account uuid;
  covering record;
BEGIN
  IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development')
    OR bound_deployment IS NULL OR btrim(bound_deployment) = ''
    OR bound_issuer IS NULL OR btrim(bound_issuer) = ''
    OR bound_subject IS NULL OR btrim(bound_subject) = ''
    OR requested_account_id IS NULL THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::timestamptz, NULL::jsonb;
    RETURN;
  END IF;

  SELECT a.id INTO resolved_account
    FROM public.auth_identities i
    INNER JOIN public.accounts a ON a.id = i.account_id AND a.state = 'active' AND a.deleted_at IS NULL
    WHERE i.provider = 'clerk' AND i.issuer = bound_issuer AND i.subject = bound_subject AND i.revoked_at IS NULL;
  IF resolved_account IS NULL
    OR resolved_account IS DISTINCT FROM requested_account_id
    OR NOT commerce_access.is_authorized_deployment(bound_environment, bound_deployment) THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::timestamptz, NULL::jsonb;
    RETURN;
  END IF;

  SELECT g.id AS grant_id, g.account_id, g.starts_at, g.ends_at, cp.purchased_terms,
      cv.environment AS catalog_environment
    INTO covering
    FROM public.access_grants g
    INNER JOIN public.payments p ON p.id = g.payment_id AND p.account_id = g.account_id
    INNER JOIN public.checkouts c ON c.id = p.checkout_id AND c.account_id = g.account_id
    INNER JOIN public.catalog_prices cp ON cp.id = c.catalog_price_id
    INNER JOIN public.catalog_versions cv ON cv.id = cp.catalog_version_id
    WHERE g.account_id = resolved_account AND g.state = 'granted'
      AND g.starts_at <= clock_timestamp() AND clock_timestamp() < g.ends_at;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'no_effective_pass'::text, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::timestamptz, NULL::jsonb;
    RETURN;
  END IF;

  -- A covering grant from another environment is a cross-environment boundary denial
  -- with zero pass fields (Topic 12.1 §1.4.9): the grant's catalog environment is
  -- compared before any effective outcome is returned.
  IF covering.catalog_environment IS DISTINCT FROM effective_pass.bound_environment THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::timestamptz, NULL::jsonb;
    RETURN;
  END IF;

  RETURN QUERY SELECT 'effective'::text, covering.account_id, covering.grant_id, covering.starts_at, covering.ends_at,
    covering.purchased_terms;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.effective_pass(public.governance_environment, text, text, text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.effective_pass(public.governance_environment, text, text, text, uuid)
  TO resume_commerce_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_access.activation_settlement(
  bound_environment public.governance_environment, payment_id uuid
) RETURNS TABLE (
  event_ref text,
  evidence_digest bytea,
  verified_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Fail-closed by construction (Topic 12.1 §3 item 6 amendment): production payment
  -- verification and settlement writes belong to Topics 6.6/7.8, so the shipped body
  -- returns zero authority everywhere. The disposable PostgreSQL fixture harness from
  -- packages/db/tests replaces this body to supply verified settlement authority, and no
  -- deployed migration ever carries fixture authority.
  RETURN;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.activation_settlement(public.governance_environment, uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION commerce_access.activation_controls_allow(
  bound_environment public.governance_environment, account_id uuid
) RETURNS TABLE (
  allowed boolean
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Fail-closed by construction (Topic 12.1 §3 item 6 amendment): the production pause
  -- record and its authorized transitions belong to RS-022, so the shipped body denies
  -- every activation until that authority exists. The disposable fixture harness replaces
  -- this body to supply explicit live-control evidence.
  RETURN QUERY SELECT false::boolean;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.activation_controls_allow(public.governance_environment, uuid) FROM PUBLIC;
--> statement-breakpoint
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['resume_governance_bootstrap', 'resume_governance_runtime',
    'resume_identity_runtime', 'resume_privacy_runtime', 'resume_eligibility_runtime',
    'resume_policy_runtime', 'resume_commerce_runtime']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION commerce_access.activation_settlement(public.governance_environment, uuid) FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON FUNCTION commerce_access.activation_controls_allow(public.governance_environment, uuid) FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.activate_pass(
  bound_environment public.governance_environment, payment_id uuid
) RETURNS TABLE (
  outcome text,
  grant_id uuid,
  account_id uuid,
  starts_at timestamptz,
  ends_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER
-- The payment_id parameter name collides with the access_grants.payment_id and
-- access_grant_events.payment_id columns. No superuser-only plpgsql.variable_conflict
-- setting is used: every colliding reference is qualified with the function name, so
-- unqualified references stay unambiguous and ambiguity errors are preserved.
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  chain record;
  chain_locked record;
  existing record;
  witness record;
  new_grant_id uuid;
  now_ts timestamptz;
  replay boolean;
BEGIN
  IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development')
    OR payment_id IS NULL THEN
    RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT p.id AS payment_row, p.account_id, p.merchant_account_id, p.currency, p.total_minor,
      p.subtotal_minor, p.provider_transaction_ref, c.id AS checkout_row, c.catalog_price_id, c.route_version_id,
      c.quoted_amount_minor, c.quoted_currency, cv.environment AS catalog_environment
    INTO chain
    FROM public.payments p
    INNER JOIN public.checkouts c ON c.id = p.checkout_id AND c.account_id = p.account_id
      AND c.merchant_account_id = p.merchant_account_id
    INNER JOIN public.catalog_prices cp ON cp.id = c.catalog_price_id
    INNER JOIN public.catalog_versions cv ON cv.id = cp.catalog_version_id
    WHERE p.id = activate_pass.payment_id AND cv.environment = bound_environment;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  -- Zero-tax frozen quote binding (Topic 12.1 §1.4.8, Gate 2): the verified payment's
  -- pre-tax subtotal is exactly the locked checkout's frozen quote; a payment that
  -- disagrees with its checkout's pinned quote never activates.
  IF chain.subtotal_minor IS DISTINCT FROM chain.quoted_amount_minor
    OR chain.currency IS DISTINCT FROM chain.quoted_currency THEN
    RETURN QUERY SELECT 'conflict'::text, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  -- Activation lock order (Topic 12.1 §1.4.10): exclusive #2 account row only, no #1.
  PERFORM a.id FROM public.accounts a
    WHERE a.id = chain.account_id AND a.state = 'active' AND a.deleted_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  -- Lock live account and environment controls immediately after exclusive #2.
  IF NOT EXISTS (
    SELECT 1 FROM commerce_access.activation_controls_allow(bound_environment, chain.account_id) ctl
    WHERE ctl.allowed IS TRUE
  ) THEN
    RETURN QUERY SELECT 'authority_unavailable'::text, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  -- Re-read the locked payment and its pinned chain under the held #2 lock and match exactly.
  SELECT p.id AS payment_row, p.account_id, p.merchant_account_id, p.currency, p.total_minor,
      p.subtotal_minor, p.provider_transaction_ref, c.id AS checkout_row, c.catalog_price_id, c.route_version_id,
      c.quoted_amount_minor, c.quoted_currency
    INTO chain_locked
    FROM public.payments p
    INNER JOIN public.checkouts c ON c.id = p.checkout_id AND c.account_id = p.account_id
      AND c.merchant_account_id = p.merchant_account_id
    INNER JOIN public.catalog_prices cp ON cp.id = c.catalog_price_id
    INNER JOIN public.catalog_versions cv ON cv.id = cp.catalog_version_id
    WHERE p.id = activate_pass.payment_id AND cv.environment = bound_environment FOR SHARE OF p, c;
  IF NOT FOUND
    OR chain_locked.payment_row IS DISTINCT FROM chain.payment_row
    OR chain_locked.checkout_row IS DISTINCT FROM chain.checkout_row
    OR chain_locked.account_id IS DISTINCT FROM chain.account_id
    OR chain_locked.merchant_account_id IS DISTINCT FROM chain.merchant_account_id
    OR chain_locked.currency IS DISTINCT FROM chain.currency
    OR chain_locked.total_minor IS DISTINCT FROM chain.total_minor
    OR chain_locked.subtotal_minor IS DISTINCT FROM chain.subtotal_minor
    OR chain_locked.quoted_amount_minor IS DISTINCT FROM chain.quoted_amount_minor
    OR chain_locked.quoted_currency IS DISTINCT FROM chain.quoted_currency
    OR chain_locked.provider_transaction_ref IS DISTINCT FROM chain.provider_transaction_ref
    OR chain_locked.catalog_price_id IS DISTINCT FROM chain.catalog_price_id
    OR chain_locked.route_version_id IS DISTINCT FROM chain.route_version_id THEN
    RETURN QUERY SELECT 'conflict'::text, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT settlement.event_ref, settlement.evidence_digest, settlement.verified_at
    INTO witness
    FROM commerce_access.activation_settlement(bound_environment, activate_pass.payment_id) settlement;
  IF NOT FOUND OR witness.event_ref IS NULL OR witness.evidence_digest IS NULL OR witness.verified_at IS NULL THEN
    RETURN QUERY SELECT 'authority_unavailable'::text, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT g.id, g.account_id, g.starts_at, g.ends_at, g.state INTO existing
    FROM public.access_grants g WHERE g.payment_id = activate_pass.payment_id;
  replay := FOUND;
  IF replay AND existing.state IS DISTINCT FROM 'granted' THEN
    RETURN QUERY SELECT 'conflict'::text, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  IF NOT replay THEN
    -- One-active-pass recheck immediately before the write, with fresh database time (I1).
    now_ts := clock_timestamp();
    IF EXISTS (
      SELECT 1 FROM public.access_grants g
      WHERE g.account_id = chain.account_id AND g.state = 'granted'
        AND g.starts_at <= now_ts AND now_ts < g.ends_at
    ) THEN
      RETURN QUERY SELECT 'active_pass'::text, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::timestamptz;
      RETURN;
    END IF;

    -- The grant and its granted ledger event commit together or neither does (I8).
    new_grant_id := gen_random_uuid();
    now_ts := clock_timestamp();
    PERFORM set_config('resume_studio.commerce_grant_transition', 'insert:' || new_grant_id::text, true);
    PERFORM set_config('resume_studio.commerce_ledger_insert', new_grant_id::text, true);
    INSERT INTO public.access_grants (id, account_id, payment_id, starts_at, ends_at, state)
      VALUES (new_grant_id, chain.account_id, activate_pass.payment_id, now_ts,
        now_ts + interval '720 hours', 'granted');
    INSERT INTO public.access_grant_events (
        id, grant_id, account_id, payment_id, event_type, authority, case_ref, event_ref,
        reason, evidence_digest, occurred_at)
      VALUES (
        gen_random_uuid(), new_grant_id, chain.account_id, activate_pass.payment_id,
        'granted', 'settlement', activate_pass.payment_id::text, activate_pass.payment_id::text,
        'Verified payment settlement activated the pass',
        witness.evidence_digest, clock_timestamp());

  END IF;

  -- Final write boundary: locked payment evidence, account state and controls are rechecked
  -- with fresh database time, and the settlement witness is compared for exact equality
  -- with the frozen pins - never mere existence - so any denial or drift aborts the whole
  -- transaction with zero committed grant or ledger rows (I8).
  IF EXISTS (
    SELECT 1 FROM public.accounts a
      WHERE a.id = chain.account_id AND a.state = 'active' AND a.deleted_at IS NULL
  ) IS NOT TRUE
    OR NOT EXISTS (
      SELECT 1 FROM commerce_access.activation_controls_allow(bound_environment, chain.account_id) ctl
      WHERE ctl.allowed IS TRUE
    )
    OR NOT EXISTS (
      SELECT 1 FROM commerce_access.activation_settlement(bound_environment, activate_pass.payment_id) settlement
      WHERE settlement.event_ref IS NOT DISTINCT FROM witness.event_ref
        AND settlement.evidence_digest IS NOT DISTINCT FROM witness.evidence_digest
        AND settlement.verified_at IS NOT DISTINCT FROM witness.verified_at
    ) THEN
    IF replay THEN
      RETURN QUERY SELECT 'authority_unavailable'::text, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::timestamptz;
      RETURN;
    END IF;
    RAISE EXCEPTION 'Pass activation failed at the final write boundary' USING ERRCODE = '40001';
  END IF;

  IF replay THEN
    RETURN QUERY SELECT 'granted'::text, existing.id, existing.account_id, existing.starts_at, existing.ends_at;
    RETURN;
  END IF;
  RETURN QUERY SELECT 'granted'::text, new_grant_id, chain.account_id, now_ts, now_ts + interval '720 hours';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.activate_pass(public.governance_environment, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.activate_pass(public.governance_environment, uuid)
  TO resume_commerce_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_access.revoke_pass(
  bound_environment public.governance_environment,
  bound_deployment text,
  payment_id uuid,
  target_grant_id uuid,
  verified_event_id uuid,
  case_ref text
) RETURNS TABLE (
  outcome text,
  grant_id uuid
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target record;
BEGIN
  IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development')
    OR bound_deployment IS NULL OR btrim(bound_deployment) = ''
    OR payment_id IS NULL OR target_grant_id IS NULL
    OR verified_event_id IS NULL OR case_ref IS NULL
    OR case_ref !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' THEN
    RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid;
    RETURN;
  END IF;

  -- Deployment authorization comes before every target-specific outcome, and the
  -- target grant's own catalog environment is bound to the caller's environment: a
  -- covering or historical grant from another environment denies with access_denied
  -- and zero state change (§1.4.9).
  IF NOT commerce_access.is_authorized_deployment(bound_environment, bound_deployment) THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid;
    RETURN;
  END IF;

  SELECT g.id AS grant_row, g.account_id, g.payment_id, g.state, cv.environment AS grant_environment
    INTO target
    FROM public.access_grants g
    INNER JOIN public.payments p ON p.id = g.payment_id AND p.account_id = g.account_id
    INNER JOIN public.checkouts c ON c.id = p.checkout_id AND c.account_id = g.account_id
      AND c.merchant_account_id = p.merchant_account_id
    INNER JOIN public.catalog_prices cp ON cp.id = c.catalog_price_id
    INNER JOIN public.catalog_versions cv ON cv.id = cp.catalog_version_id
    WHERE g.id = target_grant_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid;
    RETURN;
  END IF;
  IF target.grant_environment IS DISTINCT FROM bound_environment THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid;
    RETURN;
  END IF;
  IF target.payment_id IS DISTINCT FROM payment_id THEN
    RETURN QUERY SELECT 'conflict'::text, NULL::uuid;
    RETURN;
  END IF;

  -- Revocation follows the activation lock sequence: exclusive #2 then #7 writes (§1.4.10).
  PERFORM a.id FROM public.accounts a
    WHERE a.id = target.account_id AND a.state = 'active' AND a.deleted_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid;
    RETURN;
  END IF;

  IF target.state IS DISTINCT FROM 'granted' THEN
    RETURN QUERY SELECT 'conflict'::text, NULL::uuid;
    RETURN;
  END IF;

  -- Fail-closed (Topic 12.1 §1.4.6 and §6): the durable verified billing authority records
  -- owned by Topics 12.5/13.1 do not exist yet, so every revocation attempt denies with a
  -- typed outcome, zero grant changes and zero 'revoked' ledger rows.
  RETURN QUERY SELECT 'authority_unavailable'::text, NULL::uuid;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.revoke_pass(public.governance_environment, text, uuid, uuid, uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.revoke_pass(public.governance_environment, text, uuid, uuid, uuid, text)
  TO resume_commerce_runtime;
--> statement-breakpoint
CREATE TYPE commerce_access.pass_restoration_result AS (
  outcome text,
  grant_id uuid
);
--> statement-breakpoint
REVOKE ALL ON TYPE commerce_access.pass_restoration_result FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON TYPE commerce_access.pass_restoration_result TO resume_commerce_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_access.restore_pass(
  bound_environment public.governance_environment,
  bound_deployment text,
  payment_id uuid,
  grant_id uuid,
  revoked_event_id uuid,
  resolution_event_id uuid
) RETURNS SETOF commerce_access.pass_restoration_result
LANGUAGE plpgsql SECURITY DEFINER
-- The payment_id parameter name collides with the access_grants.payment_id and
-- access_grant_events.payment_id columns. No superuser-only plpgsql.variable_conflict
-- setting is used: every colliding reference is qualified with the function name, so
-- unqualified references stay unambiguous and ambiguity errors are preserved.
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target record;
  latest_revocation record;
BEGIN
  IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development')
    OR bound_deployment IS NULL OR btrim(bound_deployment) = ''
    OR payment_id IS NULL OR restore_pass.grant_id IS NULL
    OR revoked_event_id IS NULL OR resolution_event_id IS NULL THEN
    RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid;
    RETURN;
  END IF;

  -- Deployment authorization comes before every target-specific outcome, and the
  -- target grant's own catalog environment is bound to the caller's environment: a
  -- revoked grant from another environment denies with access_denied and zero state
  -- change (§1.4.9).
  IF NOT commerce_access.is_authorized_deployment(bound_environment, bound_deployment) THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid;
    RETURN;
  END IF;

  SELECT g.id AS grant_row, g.account_id, g.payment_id, g.state, g.starts_at, g.ends_at,
      cv.environment AS grant_environment
    INTO target
    FROM public.access_grants g
    INNER JOIN public.payments p ON p.id = g.payment_id AND p.account_id = g.account_id
    INNER JOIN public.checkouts c ON c.id = p.checkout_id AND c.account_id = g.account_id
      AND c.merchant_account_id = p.merchant_account_id
    INNER JOIN public.catalog_prices cp ON cp.id = c.catalog_price_id
    INNER JOIN public.catalog_versions cv ON cv.id = cp.catalog_version_id
    WHERE g.id = restore_pass.grant_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid;
    RETURN;
  END IF;
  IF target.grant_environment IS DISTINCT FROM bound_environment THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid;
    RETURN;
  END IF;
  IF target.payment_id IS DISTINCT FROM restore_pass.payment_id THEN
    RETURN QUERY SELECT 'conflict'::text, NULL::uuid;
    RETURN;
  END IF;

  -- Restoration follows the activation lock sequence: exclusive #2 then #7 writes (§1.4.10).
  PERFORM a.id FROM public.accounts a
    WHERE a.id = target.account_id AND a.state = 'active' AND a.deleted_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid;
    RETURN;
  END IF;

  IF target.state IS DISTINCT FROM 'revoked' THEN
    RETURN QUERY SELECT 'conflict'::text, NULL::uuid;
    RETURN;
  END IF;

  -- Latest revocation binding: the referenced revoked ledger row is the grant's most recent
  -- revocation evidence with the matching payment (§1.4.6 binding ii).
  SELECT e.id AS event_row, e.case_ref, e.event_ref INTO latest_revocation
    FROM public.access_grant_events e
    WHERE e.grant_id = restore_pass.grant_id AND e.event_type = 'revoked'
      AND e.payment_id = restore_pass.payment_id
    ORDER BY e.occurred_at DESC, e.id DESC
    LIMIT 1;
  IF NOT FOUND OR latest_revocation.event_row IS DISTINCT FROM revoked_event_id THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid;
    RETURN;
  END IF;

  -- Still-valid, non-overlapping window: expiry and overlap deny without changing the grant
  -- (§1.4.6 binding vi).
  IF clock_timestamp() >= target.ends_at THEN
    RETURN QUERY SELECT 'conflict'::text, NULL::uuid;
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.access_grants g
    WHERE g.account_id = target.account_id AND g.state = 'granted'
      AND g.id IS DISTINCT FROM restore_pass.grant_id
      AND g.starts_at < target.ends_at AND target.starts_at < g.ends_at
  ) THEN
    RETURN QUERY SELECT 'conflict'::text, NULL::uuid;
    RETURN;
  END IF;

  -- Fail-closed (Topic 12.1 §1.4.6 and §6): the durable verified billing authority records
  -- owned by Topics 12.5/13.1 do not exist yet, so every restoration attempt denies with a
  -- typed outcome, zero grant changes and zero 'restored' ledger rows.
  RETURN QUERY SELECT 'authority_unavailable'::text, NULL::uuid;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.restore_pass(public.governance_environment, text, uuid, uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.restore_pass(public.governance_environment, text, uuid, uuid, uuid, uuid)
  TO resume_commerce_runtime;
