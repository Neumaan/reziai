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

--> statement-breakpoint
DO $$
BEGIN
  IF to_regrole('resume_governance_publish') IS NULL THEN
    CREATE ROLE resume_governance_publish NOLOGIN;
  END IF;
  IF to_regrole('resume_governance_authority') IS NULL THEN
    CREATE ROLE resume_governance_authority NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint
REVOKE INSERT ON public.privileged_role_assignments, public.operator_actions, public.settings_versions,
  public.catalog_versions, public.config_publications, public.policy_bundle_snapshots, public.outbox_events
FROM resume_governance_runtime, resume_governance_bootstrap;
--> statement-breakpoint
REVOKE INSERT ON public.seller_transitions FROM resume_governance_runtime;
--> statement-breakpoint
REVOKE INSERT ON public.release_owner_designations, public.active_config_publications FROM resume_governance_bootstrap;
--> statement-breakpoint
REVOKE UPDATE (revoked_by, revoked_at) ON public.privileged_role_assignments FROM resume_governance_runtime;
--> statement-breakpoint
REVOKE UPDATE (consumed_audit_id) ON public.config_bootstrap_approvals FROM resume_governance_bootstrap;
--> statement-breakpoint
GRANT USAGE ON SCHEMA governance_access TO resume_governance_authority;
--> statement-breakpoint
CREATE TABLE governance_access.command_logins (
  login_name name PRIMARY KEY,
  environment public.governance_environment NOT NULL CHECK (environment IN ('test', 'development')),
  deployment_id text NOT NULL CHECK (deployment_id ~ '^[a-z0-9][a-z0-9.-]{1,63}$'),
  command_role text NOT NULL CHECK (command_role IN (
    'resume_governance_publish', 'resume_governance_authority', 'resume_governance_bootstrap'
  )),
  issuer text NOT NULL CHECK (length(issuer) > 0)
);
--> statement-breakpoint
REVOKE ALL ON governance_access.command_logins FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.command_login(context jsonb, required_role text)
RETURNS governance_access.command_logins
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE binding governance_access.command_logins;
BEGIN
  SELECT * INTO binding FROM governance_access.command_logins WHERE login_name = session_user;
  IF binding.command_role IS DISTINCT FROM required_role
    OR binding.environment::text IS DISTINCT FROM context->>'environment'
    OR binding.deployment_id IS DISTINCT FROM context->>'deployment'
    OR binding.issuer IS DISTINCT FROM context->>'issuer'
    OR current_setting('transaction_isolation') <> 'read committed'
    OR NOT pg_has_role(session_user, required_role, 'MEMBER')
    OR (required_role = 'resume_governance_publish') IS DISTINCT FROM
       pg_has_role(session_user, 'resume_governance_runtime', 'MEMBER')
    OR EXISTS (SELECT FROM pg_roles r WHERE pg_has_role(session_user, r.oid, 'MEMBER')
      AND (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
        OR (r.rolname <> session_user AND r.rolname <> required_role
          AND NOT (required_role = 'resume_governance_publish' AND r.rolname = 'resume_governance_runtime'))))
    OR EXISTS (SELECT FROM pg_class c WHERE c.oid = 'governance_access.command_logins'::regclass
      AND pg_has_role(session_user, c.relowner, 'MEMBER')) THEN
    RAISE EXCEPTION 'Governance command login denied' USING ERRCODE = '42501';
  END IF;
  RETURN binding;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.command_login(jsonb, text) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.command_time(context jsonb)
RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (isfinite((context->>'deadline')::timestamptz) AND isfinite((context->>'expiresAt')::timestamptz)
      AND least((context->>'deadline')::timestamptz, (context->>'expiresAt')::timestamptz) > clock_timestamp()) IS NOT TRUE THEN
    RAISE EXCEPTION 'Governance command expired' USING ERRCODE = '57014';
  END IF;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.command_time(jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.lock_command_identities(ids uuid[], bound_issuer text)
RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM a.id FROM public.accounts a WHERE a.id = ANY(ids) ORDER BY a.id FOR SHARE;
  PERFORM i.id FROM public.auth_identities i
    WHERE i.account_id = ANY(ids) AND i.provider = 'clerk' AND i.issuer = bound_issuer
    ORDER BY i.account_id, i.id FOR SHARE;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.lock_command_identities(uuid[], text) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.assert_identity_policy(
  context jsonb, settings jsonb, publication uuid, catalog uuid
) RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  evidence jsonb;
  env public.governance_environment := (context->>'environment')::public.governance_environment;
BEGIN
  SELECT q.evidence INTO evidence FROM public.identity_qualifications q
    WHERE q.environment = env AND q.deployment_id = context->>'deployment' AND q.id = settings->'identity'->>'qualification';
  IF policy_access.is_identity_qualified(env, context->>'issuer',
      coalesce(context->>'providerMaxSessionAgeMs', evidence->>'providerMaxSessionAgeMs')::bigint,
      coalesce(context->>'providerActivityQualified', evidence->>'providerActivityQualified')::boolean,
      coalesce(context->>'providerTokenLifetimeMs', evidence->>'providerTokenLifetimeMs')::bigint,
      jsonb_build_object('environment', env, 'schemaVersion', 1, 'policies', settings, 'source',
        jsonb_build_object('kind', 'published', 'publication', jsonb_build_object('id', publication),
          'catalog', jsonb_build_object('id', catalog))), evidence,
      floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) IS NOT TRUE THEN
    RAISE EXCEPTION 'Governance identity qualification unavailable' USING ERRCODE = '55000';
  END IF;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.assert_identity_policy(jsonb, jsonb, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.command_authority(context jsonb, required_role text, extra uuid[] DEFAULT '{}')
RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  binding governance_access.command_logins;
  predecessor public.config_publications;
  settings jsonb;
  owner_record public.release_owner_designations;
  actor uuid := (context->>'actorId')::uuid;
  participants uuid[];
BEGIN
  binding := governance_access.command_login(context, required_role);
  PERFORM pg_advisory_xact_lock(hashtextextended('resume-studio:configuration:' || binding.environment::text, 0));
  SELECT p.* INTO predecessor FROM public.active_config_publications a
    JOIN public.config_publications p ON p.environment = a.environment AND p.id = a.publication_id
    JOIN public.outbox_events o ON o.environment = p.environment AND o.aggregate_id = p.id
      AND o.event_kind = 'configuration.published'
    WHERE a.environment = binding.environment
      AND p.version = (SELECT max(v.version) FROM public.config_publications v WHERE v.environment = binding.environment);
  SELECT s.settings INTO settings FROM public.settings_versions s
    WHERE s.environment = binding.environment AND s.id = predecessor.settings_id;
  SELECT * INTO owner_record FROM public.release_owner_designations d WHERE d.environment = binding.environment;
  SELECT array_agg(a.account_id) INTO participants FROM public.privileged_role_assignments a
    WHERE a.environment = binding.environment AND a.revoked_at IS NULL;
  PERFORM governance_access.lock_command_identities(array_append(array_append(
    coalesce(participants, '{}') || extra, owner_record.account_id), actor), binding.issuer);
  PERFORM FROM governance_access.command_logins WHERE login_name = session_user FOR SHARE;
  binding := governance_access.command_login(context, required_role);
  PERFORM FROM public.config_bootstrap_approvals a WHERE a.environment = binding.environment
    AND a.deployment_id = binding.deployment_id ORDER BY a.request_id FOR SHARE;
  PERFORM FROM public.release_owner_designations d WHERE d.environment = binding.environment FOR UPDATE;
  PERFORM FROM public.privileged_role_assignments a WHERE a.environment = binding.environment AND a.revoked_at IS NULL
    ORDER BY a.account_id, a.id FOR UPDATE;
  IF commerce_access.is_authorized_deployment(binding.environment, binding.deployment_id) IS NOT TRUE
    OR settings->'identity'->'policy'->>'version' IS NULL
    OR settings->'identity'->'policy'->>'version' IS DISTINCT FROM context->>'policyVersion'
    OR NOT EXISTS (SELECT FROM identity_access.resolve_clerk_identity(binding.issuer, context->>'subject') i
      WHERE i.outcome = 'verified' AND i.account_id = actor)
    OR settings->'governance'->>'environment' IS DISTINCT FROM binding.environment::text
    OR owner_record.account_id IS NULL THEN
    RAISE EXCEPTION 'Current governance identity unavailable' USING ERRCODE = '42501';
  END IF;
  PERFORM governance_access.command_time(context);
  RETURN jsonb_build_object('id', predecessor.id, 'version', predecessor.version,
    'catalogId', predecessor.catalog_id, 'settingsId', predecessor.settings_id,
    'settings', settings, 'owner', owner_record.account_id, 'ownerVersion', owner_record.version);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.command_authority(jsonb, text, uuid[]) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.account_permissions(env public.governance_environment, policy jsonb, actor uuid)
RETURNS SETOF jsonb LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
  SELECT DISTINCT p.value FROM public.privileged_role_assignments a
  CROSS JOIN LATERAL jsonb_array_elements(policy->'roles') r
  CROSS JOIN LATERAL jsonb_array_elements(r.value->'permissions') p
  WHERE a.environment = env AND a.account_id = actor AND a.revoked_at IS NULL
    AND r.value->>'id' = a.role_id AND r.value->>'kind' = a.role_kind
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.account_permissions(public.governance_environment, jsonb, uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.eligible_owner_roles(
  env public.governance_environment, policy jsonb, actor uuid, issuer text
) RETURNS SETOF text LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
  SELECT a.role_id FROM public.privileged_role_assignments a
  JOIN public.accounts account ON account.id = a.account_id AND account.state = 'active' AND account.deleted_at IS NULL
  CROSS JOIN LATERAL jsonb_array_elements(policy->'roles') r
  WHERE a.environment = env AND a.account_id = actor AND a.revoked_at IS NULL AND a.role_kind = 'founder'
    AND r.value->>'id' = a.role_id AND r.value->>'kind' = 'founder' AND (policy->'ownerRoles') ? a.role_id
    AND EXISTS (SELECT FROM public.auth_identities i WHERE i.account_id = actor
      AND i.provider = 'clerk' AND i.issuer = eligible_owner_roles.issuer AND i.revoked_at IS NULL)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.eligible_owner_roles(public.governance_environment, jsonb, uuid, text) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.command_digest(input jsonb)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT encode(sha256(convert_to(commerce_access.canonical_publication_json(input), 'UTF8')), 'hex')
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.command_digest(jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.command_receipt(record public.operator_actions)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object('auditId', record.id, 'targetId', record.target_id)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.command_receipt(public.operator_actions) FROM PUBLIC;
--> statement-breakpoint
-- Historical settings commands hashed a JSON string containing their canonical request.
-- Derive that digest from the supplied validated input when looking up a pre-amendment receipt.
CREATE FUNCTION governance_access.legacy_settings_digest(action text, request jsonb)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT governance_access.command_digest(to_jsonb(commerce_access.canonical_publication_json(
    CASE action WHEN 'settings.publish' THEN
      jsonb_set(request->'proposal', '{changes}', (SELECT jsonb_agg(value ORDER BY value->>'section')
        FROM jsonb_array_elements(request->'proposal'->'changes'))) ||
        CASE WHEN request ? 'commerceTransition' THEN jsonb_build_object('commerceTransition', request->'commerceTransition')
          ELSE '{}'::jsonb END
    WHEN 'settings.rollback' THEN request - 'requestId'
    WHEN 'governance.policy.change' THEN jsonb_build_object('expected', request->'expectedActivePublication',
      'reason', request->'reason', 'policy', request->'policy' || jsonb_build_object('environment', request->'environment'))
    END
  )))
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.legacy_settings_digest(text, jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.command_replay(
  env public.governance_environment, actor uuid, action text, request jsonb, legacy_digest text DEFAULT NULL
) RETURNS public.operator_actions LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE previous public.operator_actions;
BEGIN
  SELECT * INTO previous FROM public.operator_actions a WHERE a.environment = env AND a.actor_id = actor
    AND a.action_kind = action AND a.request_id = (request->>'requestId')::uuid;
  IF FOUND AND previous.request_digest IS DISTINCT FROM governance_access.command_digest(request)
    AND (legacy_digest IS NULL OR previous.request_digest IS DISTINCT FROM legacy_digest) THEN
    RAISE EXCEPTION 'Governance request differs from committed request' USING ERRCODE = '23505';
  END IF;
  RETURN previous;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.command_replay(public.governance_environment, uuid, text, jsonb, text) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.command_audit(env public.governance_environment, actor uuid, action text,
  request jsonb, target uuid, summary jsonb) RETURNS public.operator_actions
LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO public.operator_actions (environment, actor_id, action_kind, target_id, request_id, request_digest,
    reason, change_summary, result_code)
  VALUES (env, actor, action, target, (request->>'requestId')::uuid, governance_access.command_digest(request),
    nullif(btrim(request->>'reason'), ''), summary, 'committed') RETURNING *
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.command_audit(public.governance_environment, uuid, text, jsonb, uuid, jsonb) FROM PUBLIC;

--> statement-breakpoint
CREATE FUNCTION governance_access.role_permissions(policy jsonb, role_ids text[])
RETURNS SETOF jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH RECURSIVE reachable(id) AS (
    SELECT unnest(role_ids)
    UNION
    SELECT permission.value->>'role' FROM reachable
    CROSS JOIN LATERAL jsonb_array_elements(policy->'roles') role
    CROSS JOIN LATERAL jsonb_array_elements(role.value->'permissions') permission
    WHERE role.value->>'id' = reachable.id AND permission.value->>'action' = 'governance.role.grant'
  )
  SELECT DISTINCT permission.value FROM reachable
    CROSS JOIN LATERAL jsonb_array_elements(policy->'roles') role
    CROSS JOIN LATERAL jsonb_array_elements(role.value->'permissions') permission
    WHERE role.value->>'id' = reachable.id
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.role_permissions(jsonb, text[]) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.assert_continuity(
  env public.governance_environment, policy jsonb, owner_id uuid, issuer text
) RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM governance_access.eligible_owner_roles(env, policy, owner_id, issuer))
    OR NOT EXISTS (
      SELECT FROM public.privileged_role_assignments a
      JOIN public.accounts account ON account.id = a.account_id AND account.state = 'active' AND account.deleted_at IS NULL
      WHERE a.environment = env AND a.role_kind = 'founder' AND a.revoked_at IS NULL
        AND EXISTS (SELECT FROM public.auth_identities i WHERE i.account_id = account.id AND i.provider = 'clerk'
          AND i.issuer = assert_continuity.issuer AND i.revoked_at IS NULL)
        AND EXISTS (SELECT FROM governance_access.account_permissions(env, policy, account.id) p
          WHERE p = '{"action":"governance.policy.change"}'::jsonb)
    ) THEN
    RAISE EXCEPTION 'Governance continuity conflict' USING ERRCODE = '23505';
  END IF;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.assert_continuity(public.governance_environment, jsonb, uuid, text) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.finish_command(context jsonb, state jsonb)
RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM governance_access.assert_identity_policy(context, state->'settings',
    (state->>'id')::uuid, (state->>'catalogId')::uuid);
  PERFORM governance_access.command_time(context);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.finish_command(jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.authorize_command(context jsonb, action text, request jsonb)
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
  PERFORM governance_access.lock_identity_qualification(env, context->>'deployment', state->'settings'->'identity'->>'qualification');
  PERFORM governance_access.assert_identity_policy(context, state->'settings', (state->>'id')::uuid, (state->>'catalogId')::uuid);
  PERFORM governance_access.command_time(context);
  RETURN state;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.authorize_command(jsonb, text, jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.read_authority_command_context(context jsonb, action text, request jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE state jsonb;
BEGIN
  state := governance_access.authorize_command(context, action, request);
  RETURN jsonb_build_object('publicationId', state->'id', 'catalogId', state->'catalogId',
    'policyVersion', state->'settings'->'governance'->'version', 'designationVersion', state->'ownerVersion');
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.read_authority_command_context(jsonb, text, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION governance_access.read_authority_command_context(jsonb, text, jsonb) TO resume_governance_authority;
--> statement-breakpoint
CREATE FUNCTION governance_access.record_commerce_approval(context jsonb, request jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  env public.governance_environment := (context->>'environment')::public.governance_environment;
  actor uuid := (context->>'actorId')::uuid;
  state jsonb;
  audit public.operator_actions;
  approval uuid;
  issued timestamptz;
BEGIN
  state := governance_access.authorize_command(context, 'commerce.approve', request);
  audit := governance_access.command_replay(env, actor, 'commerce.approve', request);
  IF audit.id IS NOT NULL AND audit.change_summary->>'authorityVersion' IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'Legacy approval requires a new request' USING ERRCODE = '23505';
  END IF;
  IF audit.id IS NULL THEN
    IF (request->>'expectedPublicationId')::uuid IS DISTINCT FROM (state->>'id')::uuid THEN
      RAISE EXCEPTION 'Publication changed' USING ERRCODE = '23505';
    END IF;
    issued := clock_timestamp();
    INSERT INTO public.release_approvals (environment, deployment_id, signer_account_id, designation_version,
      publication_id, catalog_id, purpose, target_evidence_digest, approved_at, authority_issued_at)
    VALUES (env, context->>'deployment', actor, (state->>'ownerVersion')::integer,
      (state->>'id')::uuid, (state->>'catalogId')::uuid, request->>'purpose', request->>'targetEvidenceDigest', issued, issued)
    RETURNING id INTO approval;
    IF NOT FOUND THEN RAISE EXCEPTION 'Approval write unavailable' USING ERRCODE = '55000'; END IF;
    audit := governance_access.command_audit(env, actor, 'commerce.approve', request, approval,
      jsonb_build_object('purpose', request->>'purpose', 'authorityVersion', 1));
  END IF;
  IF audit.id IS NULL THEN RAISE EXCEPTION 'Command audit unavailable' USING ERRCODE = '55000'; END IF;
  PERFORM governance_access.finish_command(context, state);
  RETURN governance_access.command_receipt(audit);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.record_commerce_approval(jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION governance_access.record_commerce_approval(jsonb, jsonb) TO resume_governance_authority;
--> statement-breakpoint
CREATE FUNCTION governance_access.mutate_operator(context jsonb, action text, request jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  env public.governance_environment := (context->>'environment')::public.governance_environment;
  actor uuid := (context->>'actorId')::uuid;
  target_account uuid := (request->>'accountId')::uuid;
  state jsonb;
  policy jsonb;
  audit public.operator_actions;
  assignment public.privileged_role_assignments;
  role jsonb;
  version integer;
BEGIN
  state := governance_access.authorize_command(context, action, request);
  policy := state->'settings'->'governance';
  audit := governance_access.command_replay(env, actor, action, request);
  IF audit.id IS NOT NULL THEN
    PERFORM governance_access.finish_command(context, state);
    RETURN governance_access.command_receipt(audit);
  END IF;
  IF request->>'expectedPolicy' IS DISTINCT FROM policy->>'version' THEN
    RAISE EXCEPTION 'Governance policy changed' USING ERRCODE = '23505';
  END IF;
  CASE action
    WHEN 'governance.role.grant' THEN
      SELECT value INTO role FROM jsonb_array_elements(policy->'roles') WHERE value->>'id' = request->>'roleId';
      INSERT INTO public.privileged_role_assignments (environment, account_id, role_id, role_kind, granted_by)
      VALUES (env, target_account, role->>'id', role->>'kind', actor) RETURNING * INTO assignment;
      IF NOT FOUND THEN RAISE EXCEPTION 'Assignment write unavailable' USING ERRCODE = '55000'; END IF;
      audit := governance_access.command_audit(env, actor, action, request, assignment.id,
        jsonb_strip_nulls(jsonb_build_object('accountId', target_account, 'roleId', assignment.role_id, 'policyVersion', policy->>'version',
          'founderEvidence', CASE WHEN assignment.role_kind = 'founder'
            THEN governance_access.lock_founder_evidence(env, context->>'deployment', target_account) END)));
      IF assignment.role_kind = 'founder' AND governance_access.lock_founder_evidence(
        env, context->>'deployment', target_account) IS NULL THEN
        RAISE EXCEPTION 'Founder evidence expired' USING ERRCODE = '42501';
      END IF;
    WHEN 'governance.role.revoke' THEN
      UPDATE public.privileged_role_assignments a SET revoked_by = actor, revoked_at = clock_timestamp()
      WHERE a.environment = env AND a.id = (request->>'assignmentId')::uuid AND a.revoked_at IS NULL
      RETURNING * INTO assignment;
      IF NOT FOUND THEN RAISE EXCEPTION 'Assignment changed' USING ERRCODE = '23505'; END IF;
      audit := governance_access.command_audit(env, actor, action, request, assignment.id,
        jsonb_build_object('accountId', assignment.account_id, 'roleId', assignment.role_id, 'policyVersion', policy->>'version'));
      PERFORM governance_access.assert_continuity(env, policy, (state->>'owner')::uuid, context->>'issuer');
    WHEN 'governance.owner.transfer' THEN
      version := (state->>'ownerVersion')::integer;
      IF (request->>'expectedDesignation')::integer IS DISTINCT FROM version THEN
        RAISE EXCEPTION 'Owner designation changed' USING ERRCODE = '23505';
      END IF;
      IF target_account IS NOT DISTINCT FROM (state->>'owner')::uuid THEN
        PERFORM governance_access.finish_command(context, state);
        RETURN '{"status":"unchanged"}'::jsonb;
      END IF;
      UPDATE public.release_owner_designations d SET account_id = target_account, version = d.version + 1,
        assigned_at = clock_timestamp() WHERE d.environment = env;
      IF NOT FOUND THEN RAISE EXCEPTION 'Designation write unavailable' USING ERRCODE = '55000'; END IF;
      audit := governance_access.command_audit(env, actor, action, request, target_account, jsonb_build_object(
        'previousAccountId', state->'owner', 'priorDesignationVersion', version,
        'designationVersion', version + 1,
        'policyVersion', policy->>'version'));
    ELSE
      RAISE EXCEPTION 'Unknown authority mutation' USING ERRCODE = '22023';
  END CASE;
  IF audit.id IS NULL THEN RAISE EXCEPTION 'Command audit unavailable' USING ERRCODE = '55000'; END IF;
  PERFORM governance_access.finish_command(context, state);
  RETURN governance_access.command_receipt(audit);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.mutate_operator(jsonb, text, jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.record_owner_transfer(context jsonb, request jsonb)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT governance_access.mutate_operator(context, 'governance.owner.transfer', request)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.record_owner_transfer(jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION governance_access.record_owner_transfer(jsonb, jsonb) TO resume_governance_authority;
--> statement-breakpoint
CREATE FUNCTION governance_access.grant_operator_role(context jsonb, request jsonb)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT governance_access.mutate_operator(context, 'governance.role.grant', request)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.grant_operator_role(jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION governance_access.grant_operator_role(jsonb, jsonb) TO resume_governance_authority;
--> statement-breakpoint
CREATE FUNCTION governance_access.revoke_operator_role(context jsonb, request jsonb)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT governance_access.mutate_operator(context, 'governance.role.revoke', request)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.revoke_operator_role(jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION governance_access.revoke_operator_role(jsonb, jsonb) TO resume_governance_authority;

--> statement-breakpoint
CREATE FUNCTION governance_access.store_publication(
  env public.governance_environment, actor uuid, predecessor public.config_publications,
  publication_id uuid, settings_id uuid, catalog_id uuid, next_settings jsonb, audit_id uuid, approval_id uuid
) RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  next_version integer := coalesce(predecessor.version, 0) + 1;
  legal jsonb := next_settings->'legal';
BEGIN
  IF audit_id IS NULL THEN RAISE EXCEPTION 'Publication audit unavailable' USING ERRCODE = '55000'; END IF;
  IF catalog_id IS DISTINCT FROM predecessor.catalog_id THEN
    INSERT INTO public.catalog_versions (id, environment, version, created_by)
    SELECT catalog_id, env, coalesce(max(c.version), 0) + 1, actor FROM public.catalog_versions c WHERE c.environment = env;
    IF NOT FOUND THEN RAISE EXCEPTION 'Catalog write unavailable' USING ERRCODE = '55000'; END IF;
  END IF;
  IF NOT EXISTS (SELECT FROM public.settings_versions s WHERE s.environment = env AND s.id = settings_id) THEN
    INSERT INTO public.settings_versions (id, environment, version, schema_version, settings, created_by, supersedes_id)
    VALUES (settings_id, env, next_version, 1, next_settings, actor, predecessor.settings_id);
    IF NOT FOUND THEN RAISE EXCEPTION 'Settings write unavailable' USING ERRCODE = '55000'; END IF;
  ELSIF NOT EXISTS (SELECT FROM public.settings_versions s
    WHERE s.environment = env AND s.id = settings_id AND s.settings = next_settings) THEN
    RAISE EXCEPTION 'Immutable settings reference mismatch' USING ERRCODE = '23514';
  END IF;
  INSERT INTO public.config_publications (id, environment, version, settings_id, catalog_id, prior_id, audit_id, commerce_approval_id)
  VALUES (publication_id, env, next_version, settings_id, catalog_id, predecessor.id, audit_id, approval_id);
    IF NOT FOUND THEN RAISE EXCEPTION 'Publication write unavailable' USING ERRCODE = '55000'; END IF;
  IF legal IS NOT NULL THEN
    INSERT INTO public.policy_bundle_snapshots (publication_id, environment, catalog_id, section_version,
      contractual_version, material_version, bundle_digest_sha256, notice_version, notice_digest_sha256, legal_policy)
    VALUES (publication_id, env, catalog_id, legal->>'version', legal->'contractual'->>'version',
      legal->'contractual'->>'materialVersion', legal->'contractual'->>'bundleDigestSha256',
      legal->'notice'->>'version', legal->'notice'->>'digestSha256', legal);
    IF NOT FOUND THEN RAISE EXCEPTION 'Policy bundle write unavailable' USING ERRCODE = '55000'; END IF;
  END IF;
  IF predecessor.id IS NULL THEN
    INSERT INTO public.active_config_publications VALUES (env, publication_id);
    IF NOT FOUND THEN RAISE EXCEPTION 'Active publication write unavailable' USING ERRCODE = '55000'; END IF;
  ELSE
    UPDATE public.active_config_publications a SET publication_id = store_publication.publication_id
      WHERE a.environment = env AND a.publication_id = predecessor.id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Active pointer write unavailable' USING ERRCODE = '55000'; END IF;
  END IF;
  INSERT INTO public.outbox_events (environment, event_kind, aggregate_id, dedupe_key)
  VALUES (env, 'configuration.published', publication_id, 'configuration.published:' || env || ':' || publication_id);
    IF NOT FOUND THEN RAISE EXCEPTION 'Publication event write unavailable' USING ERRCODE = '55000'; END IF;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.store_publication(public.governance_environment, uuid, public.config_publications,
  uuid, uuid, uuid, jsonb, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.check_candidate_routes(
  env public.governance_environment, deployment text, settings jsonb
) RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE route jsonb;
DECLARE evidence jsonb;
BEGIN
  IF settings ? 'commerce' AND (jsonb_typeof(settings->'commerce'->'routes') IS DISTINCT FROM 'array'
      OR jsonb_array_length(settings->'commerce'->'routes') < 1) THEN
    RAISE EXCEPTION 'Route qualification unavailable' USING ERRCODE = '55000';
  END IF;
  FOR route IN SELECT value FROM jsonb_array_elements(coalesce(settings->'commerce'->'routes', '[]')) LOOP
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
REVOKE ALL ON FUNCTION governance_access.check_candidate_routes(public.governance_environment, text, jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.lock_publication_evidence(
  env public.governance_environment, deployment text, before_settings jsonb, after_settings jsonb
) RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE route_ids uuid[];
BEGIN
  PERFORM q.id FROM public.identity_qualifications q WHERE q.environment = env AND q.deployment_id = deployment
    AND q.id IN (
      SELECT ref FROM (VALUES (before_settings), (after_settings)) snapshots(settings)
      CROSS JOIN LATERAL (
        SELECT settings->'identity'->>'qualification' AS ref
        UNION SELECT settings->'legal'->>'qualification'
        UNION SELECT 'privacy-controls.1'
        UNION SELECT value->>'qualification' FROM jsonb_array_elements(coalesce(settings->'commerce'->'routes','[]'))
        UNION SELECT value->>'qualification' FROM jsonb_array_elements(coalesce(settings->'eligibility'->'markets','[]'))
      ) refs
    ) ORDER BY q.id FOR SHARE;
  SELECT array_agg(DISTINCT (route.value->>'routeVersionId')::uuid) INTO route_ids
    FROM (VALUES (before_settings), (after_settings)) snapshots(settings)
    CROSS JOIN LATERAL jsonb_array_elements(coalesce(settings->'commerce'->'routes','[]')) route;
  PERFORM m.id FROM public.payment_merchant_accounts m WHERE m.environment = env AND EXISTS (
    SELECT FROM public.settlement_route_versions v WHERE v.id = ANY(route_ids) AND v.merchant_account_id = m.id
  ) ORDER BY m.id FOR SHARE;
  PERFORM s.id FROM public.seller_profiles s WHERE s.environment = env AND EXISTS (
    SELECT FROM public.settlement_route_versions v WHERE v.id = ANY(route_ids) AND v.seller_id = s.id
  ) ORDER BY s.id FOR SHARE;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.lock_publication_evidence(public.governance_environment, text, jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.check_publication_sections(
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
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.check_publication_sections(public.governance_environment, text, jsonb, text[]) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.rollback_section_content(section text, body jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN body IS NULL THEN NULL
    WHEN section = 'eligibility' THEN
      (body - 'version' - 'markets') || jsonb_build_object('markets',
        (SELECT coalesce(jsonb_agg(m.value - 'policyVersion' ORDER BY m.ordinality), '[]')
         FROM jsonb_array_elements(body->'markets') WITH ORDINALITY m))
    WHEN section = 'legal' THEN
      (body - 'version' - 'contractual' - 'notice') || jsonb_build_object(
        'contractual', ((body->'contractual') - ARRAY['version', 'materialVersion', 'changeNotice']) ||
          jsonb_build_object('changeNotice', (body->'contractual'->'changeNotice') - ARRAY['supersedesVersion','reacceptanceRequired']),
        'notice', ((body->'notice') - ARRAY['version', 'changeNotice']) ||
          jsonb_build_object('changeNotice', (body->'notice'->'changeNotice') - 'supersedesVersion'))
    ELSE body - 'version'
  END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.rollback_section_content(text, jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.write_settings_publication(context jsonb, action text, request jsonb, candidate jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  env public.governance_environment := (context->>'environment')::public.governance_environment;
  deployment text := context->>'deployment';
  actor uuid := (context->>'actorId')::uuid;
  state jsonb;
  before_settings jsonb;
  after_settings jsonb := candidate->'settings';
  predecessor public.config_publications;
  historical_settings jsonb;
  historical_catalog uuid;
  previous_commerce jsonb;
  next_commerce jsonb;
  route_change boolean;
  commerce_change boolean;
  approval public.release_approvals;
  audit public.operator_actions;
  permissions jsonb;
  changed_sections text[];
  request_approval jsonb := request->'commerceTransition';
  reconciliations jsonb;
  expected_reconciliations jsonb := '{}'::jsonb;
  route_diff record;
  reconciliation_id uuid;
  publication_id uuid;
  settings_id uuid;
  catalog_id uuid;
  approvers uuid[];
BEGIN
  IF action NOT IN ('settings.publish', 'settings.rollback') THEN
    RAISE EXCEPTION 'Unknown publication command' USING ERRCODE = '22023';
  END IF;
  PERFORM governance_access.command_login(context, 'resume_governance_publish');
  PERFORM pg_advisory_xact_lock(hashtextextended('resume-studio:configuration:' || env::text, 0));
  SELECT array_agg(DISTINCT s.founder_account_id) INTO approvers
  FROM public.seller_profiles s WHERE s.environment = env;
  state := governance_access.command_authority(context, 'resume_governance_publish', coalesce(approvers, '{}'));
  before_settings := state->'settings';
  SELECT coalesce(jsonb_agg(p), '[]') INTO permissions
    FROM governance_access.account_permissions(env, before_settings->'governance', actor) p;
  IF NOT EXISTS (SELECT FROM jsonb_array_elements(permissions) p WHERE p.value->>'action' = action) THEN
    RAISE EXCEPTION 'Publication action denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO audit FROM public.operator_actions a WHERE a.environment = env AND a.actor_id = actor
    AND a.action_kind = action AND a.request_id = (request->>'requestId')::uuid;
  IF audit.id IS NOT NULL THEN
    SELECT array_agg(value) INTO changed_sections FROM jsonb_array_elements_text(audit.change_summary->'sections');
    route_change := coalesce((audit.change_summary->>'sellerTransition')::boolean, false) OR EXISTS (
      SELECT FROM public.seller_transitions t WHERE t.environment = env AND t.cutover_publication_id = audit.target_id
    );
  ELSE
    IF candidate IS NULL THEN
      IF action = 'settings.publish' THEN
        SELECT coalesce(jsonb_object_agg(value->>'section', CASE WHEN value->>'section' = 'identity'
          THEN jsonb_build_object('qualification', value->'qualification') ELSE value->'values' END), '{}')
          INTO historical_settings FROM jsonb_array_elements(request->'proposal'->'changes');
      ELSE
        SELECT s.settings INTO historical_settings FROM public.config_publications p
        JOIN public.settings_versions s ON s.environment = p.environment AND s.id = p.settings_id
        WHERE p.environment = env AND p.id = (request->'target'->'publication'->>'id')::uuid;
      END IF;
      PERFORM governance_access.lock_publication_evidence(env, deployment, before_settings, historical_settings);
      PERFORM governance_access.command_time(context);
      RETURN NULL;
    END IF;
    SELECT * INTO STRICT predecessor FROM public.config_publications p WHERE p.environment = env AND p.id = (state->>'id')::uuid;
    IF (coalesce(request->'proposal',request)->'expectedActivePublication'->'publication'->>'id')::uuid
       IS DISTINCT FROM predecessor.id
       OR (coalesce(request->'proposal',request)->'expectedActivePublication'->'publication'->>'version')::integer
       IS DISTINCT FROM predecessor.version THEN
      RAISE EXCEPTION 'Active predecessor changed' USING ERRCODE = '23505';
    END IF;
    IF jsonb_typeof(after_settings) IS DISTINCT FROM 'object'
      OR governance_access.normalized_role_policy(after_settings->'governance') IS DISTINCT FROM
        governance_access.normalized_role_policy(before_settings->'governance')
      OR (after_settings - ARRAY['presentation','identity','privacy','eligibility','legal','commerce','governance']) <> '{}'::jsonb THEN
      RAISE EXCEPTION 'Invalid settings successor' USING ERRCODE = '42501';
    END IF;
    SELECT array_agg(section ORDER BY section) INTO changed_sections
      FROM (SELECT jsonb_object_keys(before_settings) UNION SELECT jsonb_object_keys(after_settings)) keys(section)
      WHERE section <> 'governance' AND before_settings->section IS DISTINCT FROM after_settings->section;
    catalog_id := (candidate->>'catalogId')::uuid;
    settings_id := (candidate->>'settingsId')::uuid;
    publication_id := (candidate->>'publicationId')::uuid;
    previous_commerce := commerce_access.commerce_policy_content(before_settings);
    next_commerce := commerce_access.commerce_policy_content(after_settings);
    route_change := (previous_commerce->'routes') IS DISTINCT FROM (next_commerce->'routes');
    commerce_change := previous_commerce IS DISTINCT FROM next_commerce OR catalog_id IS DISTINCT FROM predecessor.catalog_id;
    IF action = 'settings.rollback' THEN
      SELECT s.settings, p.catalog_id INTO historical_settings, historical_catalog
        FROM public.config_publications p JOIN public.settings_versions s ON s.environment = p.environment AND s.id = p.settings_id
        WHERE p.environment = env AND p.id = (request->'target'->'publication'->>'id')::uuid
          AND p.version = (request->'target'->'publication'->>'version')::integer;
      IF historical_catalog IS DISTINCT FROM predecessor.catalog_id OR catalog_id IS DISTINCT FROM predecessor.catalog_id
        OR governance_access.normalized_role_policy(historical_settings->'governance') IS DISTINCT FROM
          governance_access.normalized_role_policy(before_settings->'governance')
        OR (previous_commerce->'offers') IS DISTINCT FROM (next_commerce->'offers')
        OR commerce_access.commerce_policy_content(historical_settings) IS DISTINCT FROM next_commerce
        OR historical_settings->'presentation' IS DISTINCT FROM after_settings->'presentation'
        OR historical_settings->'identity' IS DISTINCT FROM after_settings->'identity'
        OR EXISTS (SELECT FROM unnest(ARRAY['privacy','eligibility','legal']) section
          WHERE governance_access.rollback_section_content(section, historical_settings->section)
            IS DISTINCT FROM governance_access.rollback_section_content(section, after_settings->section)) THEN
        RAISE EXCEPTION 'Historical rollback target denied' USING ERRCODE = '42501';
      END IF;
      IF after_settings->'legal'->'contractual' IS DISTINCT FROM before_settings->'legal'->'contractual'
        AND after_settings ? 'legal' AND (
          after_settings->'legal'->'contractual'->>'materialVersion'
            IS DISTINCT FROM after_settings->'legal'->'contractual'->>'version'
          OR after_settings->'legal'->'contractual'->'changeNotice'->'reacceptanceRequired' IS DISTINCT FROM 'true'::jsonb
          OR EXISTS (SELECT FROM public.policy_bundle_snapshots b WHERE b.environment = env AND
            b.material_version = after_settings->'legal'->'contractual'->>'materialVersion')
        ) THEN
        RAISE EXCEPTION 'Rollback cannot revive a contractual acceptance epoch' USING ERRCODE = '42501';
      END IF;
    END IF;
    IF (catalog_id IS DISTINCT FROM predecessor.catalog_id)
        IS DISTINCT FROM ((previous_commerce->'offers') IS DISTINCT FROM (next_commerce->'offers')) THEN
      RAISE EXCEPTION 'Catalog successor differs from offer change' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF cardinality(changed_sections) IS NULL OR cardinality(changed_sections) = 0 OR EXISTS (
    SELECT FROM unnest(changed_sections) section WHERE NOT permissions @>
      jsonb_build_array(jsonb_build_object('action', action, 'section', section))
  ) OR (route_change AND NOT permissions @> '[{"action":"commerce.seller.transition","section":"commerce"}]') THEN
    RAISE EXCEPTION 'Publication section scope denied' USING ERRCODE = '42501';
  END IF;
  IF audit.id IS NOT NULL THEN
    PERFORM governance_access.command_replay(env, actor, action, request, governance_access.legacy_settings_digest(action, request));
    PERFORM governance_access.lock_identity_qualification(env, deployment, before_settings->'identity'->>'qualification');
    PERFORM governance_access.finish_command(context, state);
    RETURN governance_access.command_receipt(audit);
  END IF;
  IF commerce_change IS DISTINCT FROM (request_approval IS NOT NULL) THEN
    RAISE EXCEPTION 'Publication requires exact approval' USING ERRCODE = '42501';
  END IF;
  PERFORM governance_access.lock_publication_evidence(env, deployment, before_settings, after_settings);
  PERFORM governance_access.assert_identity_policy(context, before_settings, predecessor.id, predecessor.catalog_id);
  IF commerce_change THEN
    SELECT * INTO approval FROM public.release_approvals a
      WHERE a.environment = env AND a.id = (request_approval->>'approvalId')::uuid;
    SELECT coalesce(jsonb_object_agg(key::uuid::text, value::uuid::text), '{}') INTO reconciliations
      FROM jsonb_each_text(request_approval->'reconciliations');
    IF (SELECT count(*) FROM jsonb_each_text(request_approval->'reconciliations')) <>
       (SELECT count(*) FROM jsonb_each(reconciliations)) THEN
      RAISE EXCEPTION 'Duplicate reconciliation route' USING ERRCODE = '22023';
    END IF;
    IF approval.authority_issued_at IS NULL OR approval.deployment_id IS DISTINCT FROM deployment
      OR approval.purpose IS DISTINCT FROM 'commerce-transition' OR approval.publication_id IS DISTINCT FROM predecessor.id
      OR approval.catalog_id IS DISTINCT FROM predecessor.catalog_id
      OR approval.signer_account_id IS DISTINCT FROM (state->>'owner')::uuid
      OR approval.designation_version IS DISTINCT FROM (state->>'ownerVersion')::integer
      OR NOT EXISTS (SELECT FROM public.operator_actions a WHERE a.environment = env AND a.target_id = approval.id
        AND a.actor_id = approval.signer_account_id AND a.action_kind = 'commerce.approve'
        AND a.change_summary->>'authorityVersion' = '1')
      OR NOT EXISTS (SELECT FROM governance_access.eligible_owner_roles(env, before_settings->'governance',
        approval.signer_account_id, context->>'issuer'))
      OR approval.target_evidence_digest IS DISTINCT FROM governance_access.command_digest(jsonb_build_object(
        'previous', previous_commerce, 'next', next_commerce, 'reconciliations', reconciliations)) THEN
      RAISE EXCEPTION 'Release approval does not bind this successor' USING ERRCODE = '42501';
    END IF;
    PERFORM governance_access.check_candidate_routes(env, deployment, after_settings);
  END IF;
  audit := governance_access.command_audit(env, actor, action, request, publication_id,
    (candidate->'summary') || jsonb_build_object('sections', changed_sections, 'sellerTransition', route_change));
  PERFORM governance_access.store_publication(env, actor, predecessor, publication_id, settings_id,
    catalog_id, after_settings, audit.id, approval.id);
  IF route_change THEN
    FOR route_diff IN
      SELECT source.value AS outgoing, target.value AS incoming FROM
        jsonb_array_elements(coalesce(previous_commerce->'routes','[]')) source
        FULL JOIN jsonb_array_elements(coalesce(next_commerce->'routes','[]')) target
          ON source.value->>'routeKey' = target.value->>'routeKey'
      WHERE source.value->>'routeVersionId' IS DISTINCT FROM target.value->>'routeVersionId'
    LOOP
      reconciliation_id := NULL;
      IF route_diff.outgoing IS NOT NULL THEN
        reconciliation_id := (reconciliations->>(route_diff.outgoing->>'routeVersionId'))::uuid;
        IF NOT EXISTS (SELECT FROM public.settlement_reconciliations r WHERE r.environment = env
          AND r.id = reconciliation_id AND r.state = 'verified' AND r.verified_at <= approval.approved_at
          AND r.route_version_id = (route_diff.outgoing->>'routeVersionId')::uuid
          AND r.merchant_account_id = (route_diff.outgoing->>'merchantAccountId')::uuid) THEN
          RAISE EXCEPTION 'Outgoing reconciliation unavailable' USING ERRCODE = '42501';
        END IF;
        expected_reconciliations := expected_reconciliations ||
          jsonb_build_object(route_diff.outgoing->>'routeVersionId', reconciliation_id);
      END IF;
      INSERT INTO public.seller_transitions (environment, source_route_version_id, target_route_version_id,
        expected_publication_id, outgoing_reconciliation_id, release_approval_id, request_id, actor_id, reason, cutover_publication_id)
      VALUES (env, (route_diff.outgoing->>'routeVersionId')::uuid, (route_diff.incoming->>'routeVersionId')::uuid,
        predecessor.id, reconciliation_id, approval.id, audit.request_id, actor, audit.reason, publication_id);
      IF NOT FOUND THEN RAISE EXCEPTION 'Seller transition write unavailable' USING ERRCODE = '55000'; END IF;
    END LOOP;
  END IF;
  IF commerce_change THEN
    IF expected_reconciliations IS DISTINCT FROM reconciliations THEN
      RAISE EXCEPTION 'Unexpected reconciliation reference' USING ERRCODE = '42501';
    END IF;
    PERFORM governance_access.check_candidate_routes(env, deployment, after_settings);
  END IF;
  SET CONSTRAINTS public.freeze_publication_catalog IMMEDIATE;
  PERFORM governance_access.assert_identity_policy(context, before_settings, predecessor.id, predecessor.catalog_id);
  PERFORM governance_access.assert_identity_policy(context, after_settings, publication_id, catalog_id);
  PERFORM governance_access.check_publication_sections(env, deployment, after_settings, changed_sections);
  PERFORM governance_access.command_time(context);
  RETURN governance_access.command_receipt(audit);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.write_settings_publication(jsonb, text, jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION governance_access.write_settings_publication(jsonb, text, jsonb, jsonb) TO resume_governance_publish;

--> statement-breakpoint
CREATE FUNCTION governance_access.normalized_role_policy(policy jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT policy || jsonb_build_object(
    'ownerRoles', (SELECT jsonb_agg(id ORDER BY id COLLATE "C") FROM jsonb_array_elements_text(policy->'ownerRoles') id),
    'roles', (SELECT jsonb_agg(role.value || jsonb_build_object('permissions', coalesce((
      SELECT jsonb_agg(p.value ORDER BY (p.value->>'action' || coalesce('/' || coalesce(p.value->>'section',
        p.value->>'role'), '')) COLLATE "C") FROM jsonb_array_elements(role.value->'permissions') p
    ), '[]'::jsonb)) ORDER BY (role.value->>'id') COLLATE "C") FROM jsonb_array_elements(policy->'roles') role)
  )
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.normalized_role_policy(jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION governance_access.activate_governance_policy(context jsonb, request jsonb)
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
  PERFORM governance_access.finish_command(context, state);
  RETURN governance_access.command_receipt(audit);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.activate_governance_policy(jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION governance_access.activate_governance_policy(jsonb, jsonb) TO resume_governance_authority;
--> statement-breakpoint
CREATE FUNCTION governance_access.bootstrap_genesis(context jsonb, request jsonb, summary jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  binding governance_access.command_logins;
  approval public.config_bootstrap_approvals;
  audit public.operator_actions;
  empty_predecessor public.config_publications;
  accounts uuid[];
  initial_settings jsonb := request->'runtime'->'policies';
  policy jsonb := governance_access.normalized_role_policy(initial_settings->'governance');
  owner_id uuid := (request->>'ownerId')::uuid;
  grant_entry jsonb;
  role jsonb;
  assignments jsonb := '[]';
  assignment_id uuid;
  genesis_id uuid := gen_random_uuid();
  genesis_catalog uuid := gen_random_uuid();
BEGIN
  binding := governance_access.command_login(context, 'resume_governance_bootstrap');
  PERFORM pg_advisory_xact_lock(hashtextextended('resume-studio:configuration:' || binding.environment::text, 0));
  SELECT * INTO approval FROM public.config_bootstrap_approvals a WHERE a.environment = binding.environment
    AND a.deployment_id = binding.deployment_id AND a.request_id = (request->>'requestId')::uuid;
  SELECT array_agg((grant_value->>'accountId')::uuid) INTO accounts FROM jsonb_array_elements(request->'grants') grant_value;
  accounts := array_append(array_append(coalesce(accounts, '{}'), approval.approver_id), owner_id);
  PERFORM governance_access.lock_command_identities(accounts, binding.issuer);
  PERFORM FROM governance_access.command_logins WHERE login_name = session_user FOR SHARE;
  binding := governance_access.command_login(context, 'resume_governance_bootstrap');
  SELECT * INTO approval FROM public.config_bootstrap_approvals a WHERE a.environment = binding.environment
    AND a.deployment_id = binding.deployment_id AND a.request_id = (request->>'requestId')::uuid FOR UPDATE;
  IF approval.revoked_at IS NOT NULL OR (approval.expires_at > clock_timestamp()) IS NOT TRUE
    OR approval.plan IS DISTINCT FROM request OR request->>'environment' IS DISTINCT FROM binding.environment::text
    OR request->>'deploymentId' IS DISTINCT FROM binding.deployment_id OR initial_settings ? 'commerce'
    OR NOT initial_settings ? 'identity' OR policy->>'environment' IS DISTINCT FROM binding.environment::text
    OR NOT EXISTS (SELECT FROM public.accounts a JOIN public.auth_identities i ON i.account_id = a.id
      WHERE a.id = approval.approver_id AND a.state = 'active' AND a.deleted_at IS NULL AND i.provider = 'clerk'
        AND i.issuer = binding.issuer AND i.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'Genesis plan not authorized' USING ERRCODE = '42501';
  END IF;
  IF approval.consumed_audit_id IS NOT NULL THEN
    SELECT * INTO audit FROM public.operator_actions a
      WHERE a.environment = binding.environment AND a.id = approval.consumed_audit_id
        AND a.actor_id = approval.approver_id AND a.action_kind = 'bootstrap' AND a.request_id = approval.request_id;
    IF audit.id IS NULL OR commerce_access.is_authorized_deployment(binding.environment, binding.deployment_id) IS NOT TRUE
      OR NOT EXISTS (
        SELECT FROM public.active_config_publications p
        JOIN public.config_publications v ON v.environment = p.environment AND v.id = p.publication_id
        JOIN public.outbox_events o ON o.environment = p.environment AND o.aggregate_id = p.publication_id
          AND o.event_kind = 'configuration.published'
        WHERE p.environment = binding.environment
          AND v.version = (SELECT max(x.version) FROM public.config_publications x WHERE x.environment = p.environment)
      ) THEN
      RAISE EXCEPTION 'Genesis receipt unavailable' USING ERRCODE = '55000';
    END IF;
  ELSE
    IF EXISTS (SELECT FROM public.active_config_publications WHERE environment = binding.environment)
      OR EXISTS (SELECT FROM public.config_publications WHERE environment = binding.environment)
      OR EXISTS (SELECT FROM public.settings_versions WHERE environment = binding.environment)
      OR EXISTS (SELECT FROM public.catalog_versions WHERE environment = binding.environment)
      OR EXISTS (SELECT FROM public.operator_actions WHERE environment = binding.environment)
      OR EXISTS (SELECT FROM public.privileged_role_assignments WHERE environment = binding.environment)
      OR EXISTS (SELECT FROM public.release_owner_designations WHERE environment = binding.environment) THEN
      RAISE EXCEPTION 'Genesis requires empty state' USING ERRCODE = '23505';
    END IF;
  END IF;
  FOR grant_entry IN SELECT value FROM jsonb_array_elements(request->'grants')
    ORDER BY (value->>'accountId')::uuid, value->>'roleId'
  LOOP
    SELECT value INTO role FROM jsonb_array_elements(policy->'roles') WHERE value->>'id' = grant_entry->>'roleId';
    IF role IS NULL OR NOT EXISTS (SELECT FROM public.accounts a JOIN public.auth_identities i ON i.account_id = a.id
      WHERE a.id = (grant_entry->>'accountId')::uuid AND a.state = 'active' AND a.deleted_at IS NULL
        AND i.provider = 'clerk' AND i.issuer = binding.issuer AND i.revoked_at IS NULL)
      OR (role->>'kind' = 'founder' AND (grant_entry->>'founderEvidence' IS NULL OR
        grant_entry->>'founderEvidence' IS DISTINCT FROM governance_access.lock_founder_evidence(
          binding.environment, binding.deployment_id, (grant_entry->>'accountId')::uuid))) THEN
      RAISE EXCEPTION 'Genesis founder evidence unavailable' USING ERRCODE = '42501';
    END IF;
    IF audit.id IS NULL THEN
      INSERT INTO public.privileged_role_assignments (environment, account_id, role_id, role_kind, granted_by)
      VALUES (binding.environment, (grant_entry->>'accountId')::uuid, role->>'id', role->>'kind', approval.approver_id)
      RETURNING id INTO assignment_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Genesis assignment write unavailable' USING ERRCODE = '55000'; END IF;
      assignments := assignments || jsonb_build_array(grant_entry || jsonb_build_object('id', assignment_id));
    END IF;
  END LOOP;
  IF audit.id IS NULL THEN
    PERFORM governance_access.lock_publication_evidence(binding.environment, binding.deployment_id, '{}', initial_settings);
    PERFORM governance_access.assert_identity_policy(context, initial_settings, genesis_id, genesis_catalog);
    PERFORM governance_access.assert_continuity(binding.environment, policy, owner_id, binding.issuer);
    INSERT INTO public.release_owner_designations (environment, account_id, version) VALUES (binding.environment, owner_id, 1);
    IF NOT FOUND THEN RAISE EXCEPTION 'Genesis designation unavailable' USING ERRCODE = '55000'; END IF;
    audit := governance_access.command_audit(binding.environment, approval.approver_id, 'bootstrap', request, owner_id,
      summary || jsonb_build_object('deploymentId', binding.deployment_id, 'approval', approval.reference,
        'executor', approval.executor, 'policyVersion', policy->'version', 'designationVersion', 1, 'assignments', assignments));
    PERFORM governance_access.store_publication(binding.environment, approval.approver_id, empty_predecessor,
      genesis_id, gen_random_uuid(), genesis_catalog, jsonb_set(initial_settings, '{governance}', policy), audit.id, NULL);
    UPDATE public.config_bootstrap_approvals a SET consumed_audit_id = audit.id
      WHERE a.environment = binding.environment AND a.deployment_id = binding.deployment_id AND a.request_id = approval.request_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Genesis consumption unavailable' USING ERRCODE = '55000'; END IF;
    PERFORM governance_access.assert_identity_policy(context, initial_settings, genesis_id, genesis_catalog);
    SET CONSTRAINTS public.freeze_publication_catalog IMMEDIATE;
    PERFORM governance_access.check_publication_sections(binding.environment, binding.deployment_id, initial_settings,
      ARRAY['legal','eligibility','privacy']);
    IF EXISTS (SELECT FROM jsonb_array_elements(request->'grants') g WHERE g.value ? 'founderEvidence'
      AND g.value->>'founderEvidence' IS DISTINCT FROM governance_access.lock_founder_evidence(
        binding.environment, binding.deployment_id, (g.value->>'accountId')::uuid)) THEN
      RAISE EXCEPTION 'Genesis founder evidence expired' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF approval.expires_at <= clock_timestamp() THEN RAISE EXCEPTION 'Genesis approval expired' USING ERRCODE = '42501'; END IF;
  PERFORM governance_access.command_time(context);
  RETURN governance_access.command_receipt(audit);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION governance_access.bootstrap_genesis(jsonb, jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION governance_access.bootstrap_genesis(jsonb, jsonb, jsonb) TO resume_governance_bootstrap;
