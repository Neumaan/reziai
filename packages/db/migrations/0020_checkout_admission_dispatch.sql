-- Topic 12.3 §§1.2, 2.7, 3.3, 3.4, 3.6 and 5 (checkpoint 12.3.2, approved D8): the
-- quote policy, authorized admission, dispatch and expiry amendments. 0020 owns:
--   * the strict TS/SQL validators that replace 0019's staged key-presence
--     rejection for commerce.checkout and commerce.checkoutExpirySweep (§3.6),
--   * the immutable quote pins - expires_at and the new quote_publication_id -
--     frozen at admission and thereafter equality-only (§3.3),
--   * the replacement admit_checkout ABI with receipt recovery and the
--     server-derived quote window (§1.2/§5.1),
--   * the authorized-start ABI commerce_access.start_checkout_dispatch with its
--     two check-only modes and the pinned start provenance (§5.1/§5.4),
--   * the one-use dispatch evidence table, its sole verifier writer
--     commerce_access.record_dodo_dispatch_request and the complete scope-digest
--     projection it binds (§5.2),
--   * the VOLATILE checkout_send branch of read_dodo_invocation_target that
--     performs the final locked authorization before the single send (§5.2),
--   * the removal of the generic start branch from record_dispatch_transition
--     (the approved Topic 6.6 §1.4.4a D8 amendment),
--   * and the commerce-only expiry selector read_expired_undispatched_checkouts
--     driving the §2.7 bounded sweep.
-- Migrations 0000-0018 stay byte-identical; 0019 remains the status checkpoint.

-- §3.4: owner-private strict validation of the optional commerce.checkout slice.
-- Exactly one expected key; the value must be a JSON number whose exact numeric
-- value is integral and within [20, 1440]. Truncation equality on PostgreSQL
-- numeric accepts integral decimal/exponent spellings (20.0, 2e1, 1440.000) and
-- rejects fractional and near-integer tokens without any lossy conversion. A
-- missing key at the parent level is valid; a present JSON null is not.
CREATE FUNCTION commerce_access.valid_checkout_policy(policy jsonb)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  slice jsonb;
  window_minutes numeric;
BEGIN
  IF jsonb_typeof(policy) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF NOT (policy ? 'checkout') THEN RETURN true; END IF;
  slice := policy->'checkout';
  IF jsonb_typeof(slice) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(slice)) <> 1 THEN RETURN false; END IF;
  IF jsonb_typeof(slice->'quoteWindowMinutes') IS DISTINCT FROM 'number' THEN RETURN false; END IF;
  window_minutes := (slice->>'quoteWindowMinutes')::numeric;
  RETURN trunc(window_minutes) = window_minutes
    AND window_minutes BETWEEN 20 AND 1440;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.valid_checkout_policy(jsonb) FROM PUBLIC;
--> statement-breakpoint
-- §3.6: the optional commerce.checkoutExpirySweep slice consumed only by the
-- commerce runtime. Closed object of the typed cadence (10,000-60,000 integral
-- milliseconds) and batch size (1-25), with the same exact-integral numeric
-- contract. A missing slice at the parent level is valid; JSON null is not.
CREATE FUNCTION commerce_access.checkout_expiry_sweep_valid(policy jsonb)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  slice jsonb;
  interval_ms numeric;
  batch_size numeric;
BEGIN
  IF jsonb_typeof(policy) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF NOT (policy ? 'checkoutExpirySweep') THEN RETURN true; END IF;
  slice := policy->'checkoutExpirySweep';
  IF jsonb_typeof(slice) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(slice)) <> 2 THEN RETURN false; END IF;
  IF jsonb_typeof(slice->'intervalMs') IS DISTINCT FROM 'number'
    OR jsonb_typeof(slice->'batchSize') IS DISTINCT FROM 'number' THEN RETURN false; END IF;
  interval_ms := (slice->>'intervalMs')::numeric;
  batch_size := (slice->>'batchSize')::numeric;
  RETURN trunc(interval_ms) = interval_ms AND trunc(batch_size) = batch_size
    AND interval_ms BETWEEN 10000 AND 60000
    AND batch_size BETWEEN 1 AND 25;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.checkout_expiry_sweep_valid(jsonb) FROM PUBLIC;
--> statement-breakpoint
-- §3.6: the 0020 governance guard. The 0019 staged key-presence rejection of
-- commerce.checkout and commerce.checkoutExpirySweep is replaced by their strict
-- validators; the polling validator is retained unchanged. The single guard keeps
-- covering protected publication and rollback with a commerce change, the
-- unconditional retained-commerce validation through
-- governance_access.check_publication_sections, and the protected
-- governance.policy.change path on retained commerce.
CREATE OR REPLACE FUNCTION governance_access.check_candidate_routes(
  env public.governance_environment, deployment text, settings jsonb
) RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE route jsonb;
DECLARE evidence jsonb;
BEGIN
  IF settings ? 'commerce' THEN
    IF NOT commerce_access.checkout_status_polling_valid(settings->'commerce') THEN
      RAISE EXCEPTION 'Checkout status polling policy unavailable' USING ERRCODE = '55000';
    END IF;
    IF NOT commerce_access.valid_checkout_policy(settings->'commerce') THEN
      RAISE EXCEPTION 'Checkout quote policy unavailable' USING ERRCODE = '55000';
    END IF;
    IF NOT commerce_access.checkout_expiry_sweep_valid(settings->'commerce') THEN
      RAISE EXCEPTION 'Checkout expiry sweep policy unavailable' USING ERRCODE = '55000';
    END IF;
  END IF;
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
-- §3.3: the quote provenance pin. A foreign key to the publication in the bound
-- environment; only the amended admission command can insert a non-NULL pin from
-- the current publication. Pre-0020 rows keep their existing expiry and NULL
-- provenance.
ALTER TABLE "checkouts" ADD COLUMN "quote_publication_id" uuid;
--> statement-breakpoint
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_quote_publication_fk"
  FOREIGN KEY ("quote_publication_id") REFERENCES "public"."config_publications"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- §3.3/§5.4: both quote pins are now immutable. The 0012 insert guard keeps its
-- role; the update branch additionally rejects any change of expires_at or
-- quote_publication_id - shorter or longer expiries, same-state writes, NULL
-- transitions and a swap to another valid publication all deny. Legitimate 6.6
-- transitions preserve both pins; only a fresh admission insert may set them.
CREATE OR REPLACE FUNCTION commerce_access.guard_checkout_pins() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Checkouts are permanent purchase records' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- Checkouts are populated only by the Gate 1 admission entry point (Topic 12.1 §3 item 2;
    -- Topic 12.3 §5.1 keeps that boundary for the amended command).
    IF current_setting('resume_studio.commerce_checkout_insert', true) IS DISTINCT FROM 'on' THEN
      RAISE EXCEPTION 'Checkouts are written only by commerce_access.admit_checkout' USING ERRCODE = '42501';
    END IF;
    IF NEW.state IS DISTINCT FROM 'pending' OR NEW.provider_checkout_ref IS NOT NULL THEN
      RAISE EXCEPTION 'Checkouts start in the baseline pending state before dispatch' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE: the immutable purchase pins and Gate 1 evidence are frozen at insert; only the
  -- dispatch-owned columns (state, provider checkout reference, updated_at) may move, and
  -- their state machine belongs to Topics 12.3/6.6. Topic 12.3 §3.3 adds the two quote pins:
  -- the frozen expiry and its publication provenance never change after admission.
  IF OLD.id IS DISTINCT FROM NEW.id
    OR OLD.account_id IS DISTINCT FROM NEW.account_id
    OR OLD.catalog_price_id IS DISTINCT FROM NEW.catalog_price_id
    OR OLD.route_version_id IS DISTINCT FROM NEW.route_version_id
    OR OLD.request_id IS DISTINCT FROM NEW.request_id
    OR OLD.merchant_account_id IS DISTINCT FROM NEW.merchant_account_id
    OR OLD.quoted_amount_minor IS DISTINCT FROM NEW.quoted_amount_minor
    OR OLD.quoted_currency IS DISTINCT FROM NEW.quoted_currency
    OR OLD.expires_at IS DISTINCT FROM NEW.expires_at
    OR OLD.quote_publication_id IS DISTINCT FROM NEW.quote_publication_id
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
-- §5.1/§5.4: the authorized-start provenance on the dispatch evidence row. The
-- complete start tuple is absent at seed, set only by the authorized start
-- transition and thereafter equality-only, including on the reference transition.
-- Legacy uncertain/dispatched rows preserve NULL pins and never qualify for the
-- new first-dispatch path.
ALTER TABLE "checkout_dispatch_state" ADD COLUMN "start_invocation_id" uuid;
--> statement-breakpoint
ALTER TABLE "checkout_dispatch_state" ADD COLUMN "start_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "checkout_dispatch_state" ADD COLUMN "plan_digest" text;
--> statement-breakpoint
ALTER TABLE "checkout_dispatch_state" ADD COLUMN "actor_identity_id" uuid;
--> statement-breakpoint
ALTER TABLE "checkout_dispatch_state" ADD COLUMN "bound_deployment" text;
--> statement-breakpoint
ALTER TABLE "checkout_dispatch_state" ADD COLUMN "start_publication_id" uuid;
--> statement-breakpoint
ALTER TABLE "checkout_dispatch_state" ADD COLUMN "identity_policy_version" text;
--> statement-breakpoint
ALTER TABLE "checkout_dispatch_state" ADD COLUMN "acceptance_evidence_id" uuid;
--> statement-breakpoint
ALTER TABLE "checkout_dispatch_state" ADD COLUMN "session_expires_at_ms" bigint;
--> statement-breakpoint
ALTER TABLE "checkout_dispatch_state" ADD COLUMN "deadline_ms" bigint;
--> statement-breakpoint
ALTER TABLE "checkout_dispatch_state" ADD COLUMN "send_by" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "checkout_dispatch_state" ADD CONSTRAINT "checkout_dispatch_start_tuple_shape" CHECK (
  -- Topic 12.3 §5.4/§2.7 (checkpoint 12.3.2, approved D8): the start pins are
  -- all-or-nothing with no dispatch-state coupling - a pre-0020 row keeps its
  -- NULL provenance in any state, an authorized start freezes the complete
  -- tuple in every later state, and the §2.7 expiry sweep returns an expired
  -- row to not_dispatched while the frozen tuple is retained.
  (("checkout_dispatch_state"."start_invocation_id" is null
      and "checkout_dispatch_state"."start_at" is null
      and "checkout_dispatch_state"."plan_digest" is null
      and "checkout_dispatch_state"."actor_identity_id" is null
      and "checkout_dispatch_state"."bound_deployment" is null
      and "checkout_dispatch_state"."start_publication_id" is null
      and "checkout_dispatch_state"."identity_policy_version" is null
      and "checkout_dispatch_state"."acceptance_evidence_id" is null
      and "checkout_dispatch_state"."session_expires_at_ms" is null
      and "checkout_dispatch_state"."deadline_ms" is null
      and "checkout_dispatch_state"."send_by" is null)
    or ("checkout_dispatch_state"."start_invocation_id" is not null
      and "checkout_dispatch_state"."start_at" is not null
      and "checkout_dispatch_state"."plan_digest" is not null
      and "checkout_dispatch_state"."actor_identity_id" is not null
      and "checkout_dispatch_state"."bound_deployment" is not null
      and "checkout_dispatch_state"."start_publication_id" is not null
      and "checkout_dispatch_state"."identity_policy_version" is not null
      and "checkout_dispatch_state"."acceptance_evidence_id" is not null
      and "checkout_dispatch_state"."session_expires_at_ms" is not null
      and "checkout_dispatch_state"."deadline_ms" is not null
      and "checkout_dispatch_state"."send_by" is not null))
  and ("checkout_dispatch_state"."plan_digest" is null or "checkout_dispatch_state"."plan_digest" ~ '^[0-9a-f]{64}$')
  and ("checkout_dispatch_state"."bound_deployment" is null or btrim("checkout_dispatch_state"."bound_deployment") <> '')
  and ("checkout_dispatch_state"."identity_policy_version" is null
    or "checkout_dispatch_state"."identity_policy_version" ~ '^[a-z0-9][a-z0-9.-]{0,63}$')
  and ("checkout_dispatch_state"."session_expires_at_ms" is null or "checkout_dispatch_state"."session_expires_at_ms" > 0)
  and ("checkout_dispatch_state"."deadline_ms" is null or "checkout_dispatch_state"."deadline_ms" > 0)
  and ("checkout_dispatch_state"."deadline_ms" is null or "checkout_dispatch_state"."deadline_ms" <= "checkout_dispatch_state"."session_expires_at_ms")
  and ("checkout_dispatch_state"."start_at" is null or isfinite("checkout_dispatch_state"."start_at"))
  and ("checkout_dispatch_state"."send_by" is null or isfinite("checkout_dispatch_state"."send_by")));
--> statement-breakpoint
ALTER TABLE "checkout_dispatch_state" ADD CONSTRAINT "checkout_dispatch_start_actor_fk"
  FOREIGN KEY ("actor_identity_id") REFERENCES "public"."auth_identities"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checkout_dispatch_state" ADD CONSTRAINT "checkout_dispatch_start_publication_fk"
  FOREIGN KEY ("start_publication_id") REFERENCES "public"."config_publications"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "checkout_dispatch_state" ADD CONSTRAINT "checkout_dispatch_start_acceptance_fk"
  FOREIGN KEY ("acceptance_evidence_id") REFERENCES "public"."policy_acceptance_events"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- §5.4: the extended dispatch evidence guard. The start tuple is set only by the
-- authorized start transition (not_dispatched -> dispatch_started_uncertain) and
-- is equality-only afterwards, including on the reference transition
-- (dispatch_started_uncertain -> dispatched).
CREATE OR REPLACE FUNCTION commerce_access.guard_dispatch_evidence()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.checkout_id IS DISTINCT FROM OLD.checkout_id OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at
    OR NEW.updated_at < OLD.updated_at OR NOT (
      (OLD.dispatch_state = 'not_dispatched' AND NEW.dispatch_state = 'dispatch_started_uncertain')
      OR (OLD.dispatch_state = 'dispatch_started_uncertain' AND NEW.dispatch_state = 'dispatched')
    )
  THEN RAISE EXCEPTION 'Invalid checkout dispatch transition' USING ERRCODE = '23514'; END IF;
  IF OLD.dispatch_state = 'not_dispatched' THEN
    IF NEW.start_invocation_id IS NULL OR NEW.start_at IS NULL OR NEW.plan_digest IS NULL
      OR NEW.actor_identity_id IS NULL OR NEW.bound_deployment IS NULL OR NEW.start_publication_id IS NULL
      OR NEW.identity_policy_version IS NULL OR NEW.acceptance_evidence_id IS NULL
      OR NEW.session_expires_at_ms IS NULL OR NEW.deadline_ms IS NULL OR NEW.send_by IS NULL THEN
      RAISE EXCEPTION 'The authorized start must pin the complete start tuple' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF NEW.start_invocation_id IS DISTINCT FROM OLD.start_invocation_id
      OR NEW.start_at IS DISTINCT FROM OLD.start_at
      OR NEW.plan_digest IS DISTINCT FROM OLD.plan_digest
      OR NEW.actor_identity_id IS DISTINCT FROM OLD.actor_identity_id
      OR NEW.bound_deployment IS DISTINCT FROM OLD.bound_deployment
      OR NEW.start_publication_id IS DISTINCT FROM OLD.start_publication_id
      OR NEW.identity_policy_version IS DISTINCT FROM OLD.identity_policy_version
      OR NEW.acceptance_evidence_id IS DISTINCT FROM OLD.acceptance_evidence_id
      OR NEW.session_expires_at_ms IS DISTINCT FROM OLD.session_expires_at_ms
      OR NEW.deadline_ms IS DISTINCT FROM OLD.deadline_ms
      OR NEW.send_by IS DISTINCT FROM OLD.send_by THEN
      RAISE EXCEPTION 'The authorized start tuple is immutable after the start transition' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- §5.2: the provenance-only dispatch request record. Insert-only, immutable for
-- the financial evidence retention period, owner-owned, no runtime enumeration or
-- general replay reader. The closed representation stores only the destination
-- base and the fixed derivation inputs; no provider-hosted buyer URL, response
-- body, payment instrument, contact detail, signing material, reusable token,
-- raw claim or arbitrary metadata is stored.
CREATE TABLE commerce_access.dodo_dispatch_requests (
  checkout_id uuid PRIMARY KEY,
  invocation_id uuid NOT NULL,
  start_at timestamptz NOT NULL,
  plan_digest text NOT NULL,
  send_by timestamptz NOT NULL,
  deadline_ms bigint NOT NULL,
  publication_id uuid NOT NULL,
  binding_generation bigint NOT NULL,
  scope_version integer NOT NULL,
  scope_digest text NOT NULL,
  encoding_version integer NOT NULL,
  provider_origin text NOT NULL,
  method text NOT NULL,
  path text NOT NULL,
  idempotency_key text NOT NULL,
  provider_product_ref text NOT NULL,
  ttl_minutes integer NOT NULL,
  return_url_base text NOT NULL,
  provider_request_digest text NOT NULL,
  merchant_account_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT dodo_dispatch_requests_shape CHECK (
    scope_version = 1 and encoding_version = 1
      and plan_digest ~ '^[0-9a-f]{64}$' and scope_digest ~ '^[0-9a-f]{64}$'
      and provider_request_digest ~ '^[0-9a-f]{64}$'
      and deadline_ms > 0 and binding_generation > 0
      and ttl_minutes between 15 and 1440
      and method = 'POST' and path = '/checkouts'
      and idempotency_key = 'checkout:' || checkout_id::text
      and octet_length(provider_product_ref) between 1 and 256
      and octet_length(return_url_base) between 1 and 2048
      and octet_length(provider_origin) between 8 and 256
      and provider_origin like 'https://%'
      and return_url_base like 'https://%'
      and position('?' in return_url_base) = 0 and position('#' in return_url_base) = 0
      and position('@' in return_url_base) = 0
      and isfinite(start_at) and isfinite(send_by) and isfinite(recorded_at)),
  CONSTRAINT dodo_dispatch_requests_publication_fk FOREIGN KEY (publication_id)
    REFERENCES public.config_publications(id),
  CONSTRAINT dodo_dispatch_requests_checkout_fk FOREIGN KEY (checkout_id)
    REFERENCES public.checkouts(id),
  CONSTRAINT dodo_dispatch_requests_merchant_fk FOREIGN KEY (merchant_account_id)
    REFERENCES public.payment_merchant_accounts(id)
);
--> statement-breakpoint
CREATE TRIGGER dodo_dispatch_requests_no_delete BEFORE DELETE ON commerce_access.dodo_dispatch_requests
  FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER dodo_dispatch_requests_no_truncate BEFORE TRUNCATE ON commerce_access.dodo_dispatch_requests
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER dodo_dispatch_requests_no_update BEFORE UPDATE ON commerce_access.dodo_dispatch_requests
  FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
-- §5.1.1 helper: the authoritative identity policy version under #1, read from the
-- active publication the same way the RS-002 gateway derives its observation. The
-- dispatch commands compare the gateway-observed version against this value, so a
-- stale gateway authority cannot cross the locked SQL boundary.
CREATE FUNCTION commerce_access.active_identity_policy_version(bound_environment public.governance_environment)
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.settings->'identity'->'policy'->>'version'
  FROM public.active_config_publications a
  JOIN public.config_publications p ON p.environment = a.environment AND p.id = a.publication_id
  JOIN public.settings_versions s ON s.environment = p.environment AND s.id = p.settings_id
  WHERE a.environment = active_identity_policy_version.bound_environment
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.active_identity_policy_version(public.governance_environment) FROM PUBLIC;
--> statement-breakpoint
-- §5.2 producer: the owner-private complete scope projection with its versioned
-- digest. One implementation of the existing candidate predicates, parameterized
-- by a single fresh clock sample so the previous-slot cutoff is evaluated after
-- every authority and checkout/request lock wait. The canonical v1 array is
-- [version, environment, deploymentId, publicationId, settingsSchemaVersion,
-- operations, candidates]: version and schema version are canonical decimal
-- strings, the operations array follows the fixed provider-operations order with
-- canonical decimal values, and each candidate (sorted by lowercase merchant UUID)
-- is [merchantAccountId, providerMerchantRef, apiCredentialRef, webhookSecretRef,
-- bindingGeneration, keyGeneration, currentSlotRef, previousSlotRef,
-- previousValidUntil] with exact unsigned decimal generations, JSON nulls for an
-- absent previous slot/cutoff and the same six-fraction UTC text as
-- read_dodo_verifier_candidates. The digest is SHA-256 over the compact UTF-8
-- bytes, identical to the TypeScript producer.
CREATE FUNCTION commerce_access.dodo_checkout_scope(sample timestamptz)
RETURNS TABLE (publication_id uuid, schema_version integer, operations jsonb, candidates jsonb,
  scope_digest text, candidate_keys uuid[])
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  scope commerce_access.provider_verifier_logins;
  policy record;
  candidate_rows record;
  operations jsonb;
  candidates jsonb := '[]'::jsonb;
  keys uuid[] := ARRAY[]::uuid[];
  candidate_count integer := 0;
  digest_input jsonb;
BEGIN
  IF sample IS NULL OR NOT isfinite(sample) THEN RETURN; END IF;
  scope := commerce_access.dodo_scope();
  IF scope.login_name IS NULL THEN RETURN; END IF;
  SELECT p.publication_id, p.schema_version, p.operations INTO policy
    FROM commerce_access.dodo_policy(scope.environment) p;
  IF policy.publication_id IS NULL OR NOT commerce_access.dodo_valid_operations(policy.operations) THEN RETURN; END IF;

  FOR candidate_rows IN
    SELECT c.id AS merchant_account_id, c.provider_merchant_ref, c.api_credential_ref, c.webhook_secret_ref,
      k.generation AS key_generation, k.current_slot_ref,
      CASE WHEN cutoff > dodo_checkout_scope.sample THEN k.previous_slot_ref END AS old_slot,
      CASE WHEN cutoff > dodo_checkout_scope.sample THEN cutoff END AS old_cutoff,
      b.generation AS binding_generation
    FROM public.payment_merchant_accounts c
    LEFT JOIN LATERAL commerce_access.dodo_binding(scope.environment, scope.deployment_id, c.id) b
      ON b.evidence_class = scope.evidence_class
    LEFT JOIN commerce_access.provider_webhook_keysets k ON k.environment = scope.environment
      AND k.merchant_account_id = c.id AND k.current_revoked_at IS NULL
    LEFT JOIN LATERAL (SELECT commerce_access.dodo_previous_cutoff(k) AS cutoff) expiry ON true
    WHERE c.environment = scope.environment AND c.provider = 'dodo' AND c.state IN ('active','drain_only')
      AND commerce_access.dodo_route_approved(scope.environment, scope.deployment_id, c.id, NULL)
    ORDER BY c.id
  LOOP
    candidate_count := candidate_count + 1;
    IF candidate_count > 8 THEN RETURN; END IF;
    IF candidate_rows.key_generation IS NULL OR candidate_rows.binding_generation IS NULL
      OR candidate_rows.provider_merchant_ref IS NULL OR candidate_rows.api_credential_ref IS NULL
      OR candidate_rows.webhook_secret_ref IS NULL OR candidate_rows.current_slot_ref IS NULL THEN
      RETURN;
    END IF;
    keys := keys || candidate_rows.merchant_account_id;
    -- jsonb || jsonb concatenates element-wise, so the per-candidate tuple is
    -- wrapped once: the digest producer appends each candidate as one nested
    -- nine-field array, byte-identical to the TypeScript producer.
    candidates := candidates || jsonb_build_array(jsonb_build_array(
      candidate_rows.merchant_account_id::text, candidate_rows.provider_merchant_ref,
      candidate_rows.api_credential_ref, candidate_rows.webhook_secret_ref,
      candidate_rows.binding_generation::text, candidate_rows.key_generation::text,
      candidate_rows.current_slot_ref, candidate_rows.old_slot,
      CASE WHEN candidate_rows.old_cutoff IS NULL THEN NULL
        ELSE to_char(candidate_rows.old_cutoff AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END));
  END LOOP;
  IF candidate_count < 1 THEN RETURN; END IF;

  operations := jsonb_build_array(
    (policy.operations->>'ingressSourcePerMinute'), (policy.operations->>'ingressDeploymentPerMinute'),
    (policy.operations->>'ingressConcurrent'), (policy.operations->>'ingressDeadlineMs'),
    (policy.operations->>'providerDeadlineMs'), (policy.operations->>'providerConnectMs'),
    (policy.operations->>'providerAttemptMs'), (policy.operations->>'providerAttempts'),
    (policy.operations->>'providerStartsPerSecond'), (policy.operations->>'providerStartsPerMinute'),
    (policy.operations->>'providerConcurrent'));
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(operations) value WHERE jsonb_typeof(value) IS DISTINCT FROM 'string') THEN
    RETURN;
  END IF;

  digest_input := jsonb_build_array('1', scope.environment::text, scope.deployment_id,
    policy.publication_id::text, policy.schema_version::text, operations, candidates);
  RETURN QUERY SELECT policy.publication_id, policy.schema_version, policy.operations, candidates,
    encode(sha256(convert_to(commerce_access.canonical_publication_json(digest_input), 'UTF8')), 'hex'), keys;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.dodo_checkout_scope(timestamptz) FROM PUBLIC;
--> statement-breakpoint
-- §1.2/§5.1: the replacement admission command. The old 16-argument signature is
-- dropped explicitly in this migration; under the commerce login it must resolve
-- to no function. The replacement removes caller-supplied expiry and merchant,
-- resolves the merchant from the immutable price and its registry links, derives
-- expires_at from the active commerce.checkout publication, pins that publication,
-- and serves both new admission and exact receipt recovery under the §1.2 order.
DROP FUNCTION commerce_access.admit_checkout(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, uuid, uuid, uuid, uuid, bigint, char, timestamptz);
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
  quoted_amount_minor bigint,
  quoted_currency char(3)
) RETURNS SETOF commerce_access.checkout_admission_result
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  resolved_account uuid;
  resolved_identity uuid;
  existing record;
  existing_price record;
  chain record;
  deployment_ok boolean;
  gate_one record;
  gate_one_row record;
  gate_one_rows integer := 0;
  gate_one_rerun record;
  gate_one_rerun_rows integer := 0;
  quote record;
  quote_rerun record;
  active_settings jsonb;
  active_publication uuid;
  quote_window_minutes numeric;
  qual_id text;
  now_ts timestamptz;
  derived_expires_at timestamptz;
  new_checkout_id uuid;
BEGIN
  -- (1) input discipline (Topic 12.1 §1.4.10 step 1; Topic 12.3 §5.1 removes the
  -- caller-supplied expiry and merchant arguments entirely).
  IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development')
    OR bound_deployment IS NULL OR btrim(bound_deployment) = ''
    OR bound_issuer IS NULL OR btrim(bound_issuer) = ''
    OR bound_subject IS NULL OR btrim(bound_subject) = ''
    OR requested_account_id IS NULL OR catalog_price_id IS NULL OR request_id IS NULL
    OR quoted_amount_minor IS NULL OR quoted_amount_minor <= 0
    OR quoted_currency IS NULL OR quoted_currency !~ '^[A-Z]{3}$'
    OR requested_market IS NULL OR char_length(requested_market) NOT BETWEEN 2 AND 32
    OR requested_market !~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'
    OR requested_offer_id IS NULL OR requested_offer_id !~ '^[a-z0-9][a-z0-9.-]{0,63}$' THEN
    RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  -- (2) shared #1 configuration advisory lock, the identical key governance writers take exclusively.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:configuration:' || bound_environment::text, 0));

  -- (3) resolve the actor from the verified claim pair; bind the requested account and deployment.
  SELECT a.id, i.id INTO resolved_account, resolved_identity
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

  -- (4) exclusive #2 account row lock. After the account wait the live account and the
  -- exact live Clerk identity are re-read under its shared row lock, and the consumed
  -- deployment approval is re-verified; the locks are held through the response
  -- transaction (§1.2 exact transaction order).
  PERFORM a.id FROM public.accounts a
    WHERE a.id = resolved_account AND a.state = 'active' AND a.deleted_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  PERFORM i.id FROM public.auth_identities i
    WHERE i.provider = 'clerk' AND i.issuer = bound_issuer AND i.subject = bound_subject
      AND i.account_id = resolved_account AND i.revoked_at IS NULL
    FOR SHARE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  -- (5) the restricted recovery lookup by the claims-resolved account and request ID.
  -- Current-offer resolution, active-pass and pending-checkout checks cannot
  -- short-circuit this lookup before it (§1.2).
  SELECT c.id, c.state, c.expires_at, c.merchant_account_id, c.route_version_id,
      c.quoted_amount_minor, c.quoted_currency, cp.id AS price_id, cp.sku, cp.market,
      cp.currency AS price_currency, cp.amount_minor, cv.environment AS catalog_environment
    INTO existing
    FROM public.checkouts c
    INNER JOIN public.catalog_prices cp ON cp.id = c.catalog_price_id AND cp.catalog_version_id = c.catalog_id
    INNER JOIN public.catalog_versions cv ON cv.id = cp.catalog_version_id
    WHERE c.account_id = resolved_account AND c.request_id = admit_checkout.request_id
    FOR UPDATE OF c;
  IF existing.id IS NOT NULL THEN
    -- Authorization precedes any receipt or conflict: revoked identity, inactive or
    -- deleted account, unauthorized deployment, foreign catalog environment or failed
    -- ownership deny with the same zero-field access_denied before either a receipt
    -- or a conflict is considered (V20). Stale acceptance or revoked eligibility
    -- alone does not prevent an authorized receipt read.
    IF existing.catalog_environment IS DISTINCT FROM bound_environment
      OR NOT commerce_access.is_authorized_deployment(bound_environment, bound_deployment) THEN
      RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
      RETURN;
    END IF;
    -- Recheck the consumed, unrevoked deployment binding at the decision, under its
    -- existing row lock, and derive the authorization time from a fresh database clock.
    SELECT approval.revoked_at IS NULL INTO deployment_ok
      FROM public.config_bootstrap_approvals approval
      INNER JOIN public.config_publications initial ON initial.environment = approval.environment
        AND initial.audit_id = approval.consumed_audit_id AND initial.version = 1
      WHERE approval.environment = bound_environment AND approval.deployment_id = bound_deployment
      FOR SHARE OF approval;
    IF NOT FOUND OR NOT deployment_ok THEN
      RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
      RETURN;
    END IF;
    now_ts := clock_timestamp();
    -- Validate the immutable catalog environment and merchant/route chain before
    -- comparing submitted fields: the frozen price's route and merchant must remain
    -- internally bound, and the merchant derived from the frozen price must match
    -- the checkout pin on replay (§1.2).
    SELECT r.merchant_account_id, r.seller_id INTO chain
      FROM public.catalog_prices cp
      INNER JOIN public.catalog_versions cv2 ON cv2.id = cp.catalog_version_id
      INNER JOIN public.settlement_route_versions r ON r.environment = cv2.environment AND r.id = cp.route_version_id
      INNER JOIN public.payment_merchant_accounts m ON m.environment = r.environment AND m.id = r.merchant_account_id
      INNER JOIN public.seller_profiles s ON s.environment = r.environment AND s.id = r.seller_id
      WHERE cp.id = existing.price_id AND cp.route_version_id = existing.route_version_id
        AND cv2.environment = bound_environment;
    IF NOT FOUND OR chain.merchant_account_id IS DISTINCT FROM existing.merchant_account_id THEN
      RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
      RETURN;
    END IF;
    -- Exact tuple match returns the frozen receipt unchanged - recovery never
    -- renews expiry or performs resolution. A mismatch under valid scope is the
    -- typed conflict with zero checkout fields and zero writes.
    IF existing.sku IS DISTINCT FROM requested_offer_id
      OR existing.market IS DISTINCT FROM requested_market
      OR existing.price_currency IS DISTINCT FROM quoted_currency
      OR existing.amount_minor IS DISTINCT FROM quoted_amount_minor
      OR existing.price_id IS DISTINCT FROM admit_checkout.catalog_price_id THEN
      RETURN QUERY SELECT 'conflict'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'admitted'::text, existing.id, resolved_account, existing.merchant_account_id, existing.expires_at;
    RETURN;
  END IF;

  -- (6) a genuinely new request keeps Topic 12.1's remaining ordered locks, then
  -- verifies the effective published offer under them.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:eligibility:' || resolved_account::text, 0));
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:policy:' || resolved_account::text, 0));

  SELECT s.settings, p.id INTO active_settings, active_publication
    FROM public.active_config_publications a
    INNER JOIN public.config_publications p ON p.environment = a.environment AND p.id = a.publication_id
    INNER JOIN public.settings_versions s ON s.environment = p.environment AND s.id = p.settings_id
    WHERE a.environment = admit_checkout.bound_environment;
  IF NOT FOUND OR active_settings IS NULL THEN
    RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  -- The quote-window policy: authoritative SQL admission denies new checkout
  -- creation with the typed offer_unavailable when the checkout policy is absent
  -- or invalid (§3.4 runtime isolation).
  IF active_settings ? 'commerce' THEN
    quote_window_minutes := CASE WHEN commerce_access.valid_checkout_policy(active_settings->'commerce')
      THEN (active_settings->'commerce'->'checkout'->>'quoteWindowMinutes')::numeric END;
  END IF;
  IF quote_window_minutes IS NULL THEN
    RETURN QUERY SELECT 'offer_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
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

  -- (7) authoritative account-wide recheck under the held lock with fresh database time.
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

  -- (8) quote freshness: re-resolve the active catalog under the lock; the merchant
  -- is resolved from the immutable price and its registry links and checked against
  -- the current qualified route on new admission. The frozen row is the source of
  -- the inserted commercial terms (§1.2).
  SELECT cp.id AS price_id, cp.route_version_id, cp.sku, cp.market, cp.currency AS price_currency,
      cp.amount_minor, rr.route->>'routeVersionId' AS active_route_version,
      rr.route->>'merchantAccountId' AS active_merchant,
      frozen_route.merchant_account_id AS registered_merchant
    INTO quote
    FROM public.active_config_publications acp
    INNER JOIN public.config_publications p ON p.environment = acp.environment AND p.id = acp.publication_id
    INNER JOIN public.catalog_prices cp ON cp.catalog_version_id = p.catalog_id AND cp.id = catalog_price_id
    INNER JOIN public.settlement_route_versions frozen_route
      ON frozen_route.environment = bound_environment AND frozen_route.id = cp.route_version_id
    CROSS JOIN LATERAL commerce_access.resolve_active_route(bound_environment, bound_deployment, bound_issuer,
      bound_provider_max_session_age_ms, bound_provider_activity_qualified, bound_provider_token_lifetime_ms,
      requested_market, quoted_currency) rr
    WHERE acp.environment = bound_environment;
  IF NOT FOUND
    OR quote.sku IS DISTINCT FROM requested_offer_id
    OR quote.market IS DISTINCT FROM requested_market
    OR quote.price_currency IS DISTINCT FROM quoted_currency
    OR quote.amount_minor IS DISTINCT FROM quoted_amount_minor
    -- The merchant is resolved from the immutable price and its registry links and
    -- checked against the current qualified route on new admission (§1.2): the
    -- frozen price's route must be the current route version, and the route's
    -- registered merchant must be that route's merchant.
    OR quote.route_version_id::text IS DISTINCT FROM quote.active_route_version
    OR quote.active_merchant IS DISTINCT FROM quote.registered_merchant::text
    OR NOT commerce_access.active_offer_matches(admit_checkout.bound_environment, catalog_price_id) THEN
    RETURN QUERY SELECT 'offer_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  -- (9) the checkouts write at #7, with the frozen commercial terms, the Gate 1
  -- pins and the two quote pins: the window derived from the active publication
  -- at the decision clock, and that publication's UUID as provenance (§3.3).
  derived_expires_at := clock_timestamp() + make_interval(mins => quote_window_minutes::int);
  PERFORM set_config('resume_studio.commerce_checkout_insert', 'on', true);
  INSERT INTO public.checkouts (
      id, account_id, catalog_price_id, route_version_id, request_id, merchant_account_id,
      provider_checkout_ref, state, quoted_amount_minor, quoted_currency,
      created_at, expires_at, updated_at,
      acceptance_id, policy_publication_id, accepted_contractual_version, accepted_material_version,
      accepted_bundle_digest, accepted_document_versions, accepted_notice_version, catalog_id,
      quote_publication_id)
    VALUES (
      gen_random_uuid(), resolved_account, quote.price_id, quote.route_version_id, request_id,
      quote.active_merchant::uuid, NULL, 'pending', quote.amount_minor, quote.price_currency,
      clock_timestamp(), derived_expires_at, clock_timestamp(),
      gate_one.acceptance_id, gate_one.policy_publication_id, gate_one.contractual_version,
      gate_one.material_version, gate_one.bundle_digest_sha256, gate_one.document_versions,
      gate_one.notice_document_version, gate_one.policy_catalog_id, active_publication)
    RETURNING id INTO new_checkout_id;

  -- (10) post-write rerun with fresh database time: the deployment, the verifier,
  -- the quote and the original publication/pins/remaining-time checks rerun before
  -- the function returns; any denial or mismatch aborts the whole transaction so
  -- zero checkout rows and no success response survive (Topic 12.1 §1.4.10 step 9;
  -- Topic 12.3 §3.3).
  IF NOT commerce_access.is_authorized_deployment(bound_environment, bound_deployment)
    OR derived_expires_at <= clock_timestamp()
    OR (SELECT a.publication_id FROM public.active_config_publications a
        WHERE a.environment = bound_environment) IS DISTINCT FROM active_publication THEN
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

  RETURN QUERY SELECT 'admitted'::text, new_checkout_id, resolved_account, quote.active_merchant::uuid, derived_expires_at;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.admit_checkout(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, uuid, uuid, uuid, bigint, char) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.admit_checkout(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, uuid, uuid, uuid, bigint, char)
  TO resume_commerce_runtime;
--> statement-breakpoint
-- §5.1: the authorized-start ABI. One narrowly scoped commerce grant carries the
-- three modes: the zero-write check-only prepare gate (resolving the originating
-- merchant UUID for the trusted server-side caller), the committed start
-- transition that pins the complete start provenance, and the zero-write
-- check-only exposure gate. The store fixes the mode; no browser selector reaches
-- this parameter.
CREATE FUNCTION commerce_access.start_checkout_dispatch(
  bound_environment public.governance_environment,
  bound_deployment text,
  bound_issuer text,
  bound_provider_max_session_age_ms bigint,
  bound_provider_activity_qualified boolean,
  bound_provider_token_lifetime_ms bigint,
  bound_subject text,
  requested_account_id uuid,
  checkout_id uuid,
  checkout_request_id uuid,
  invocation_id uuid,
  plan_digest text,
  verified_identity_policy_version text,
  session_expires_at_ms bigint,
  deadline_ms bigint,
  send_by timestamptz,
  operation text,
  expected_merchant_account_id uuid,
  expected_provider_checkout_ref text,
  provider_session_expires_at timestamptz
) RETURNS TABLE (outcome text, dispatch_state text, merchant_account_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  resolved_account uuid;
  resolved_identity uuid;
  founder_account uuid;
  founder_identity uuid;
  target record;
  chain record;
  scope record;
  gate_one record;
  gate_one_row record;
  gate_one_rows integer := 0;
  active_settings jsonb;
  active_publication uuid;
  identity_version text;
  deployment_ok boolean;
  qual_id text;
  now_ts timestamptz;
  now_ms bigint;
  cutoff_ms bigint;
  pinned record;
BEGIN
  -- (1) closed-mode input discipline (§5.1). All modes require the verified
  -- binding, deadline, account, checkout, request and invocation, and the current
  -- verified identity-policy version.
  IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development')
    OR bound_deployment IS NULL OR btrim(bound_deployment) = ''
    OR bound_issuer IS NULL OR btrim(bound_issuer) = ''
    OR bound_subject IS NULL OR btrim(bound_subject) = ''
    OR bound_provider_max_session_age_ms IS NULL OR bound_provider_max_session_age_ms <= 0
      OR bound_provider_max_session_age_ms > (86400000::bigint * 365)
    OR bound_provider_activity_qualified IS NULL
    OR bound_provider_token_lifetime_ms IS NULL
      OR bound_provider_token_lifetime_ms NOT BETWEEN 1000 AND 300000
    OR requested_account_id IS NULL OR checkout_id IS NULL OR checkout_request_id IS NULL
    OR invocation_id IS NULL OR verified_identity_policy_version IS NULL
    OR btrim(verified_identity_policy_version) = ''
    OR verified_identity_policy_version !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR session_expires_at_ms IS NULL OR session_expires_at_ms <= 0
    OR deadline_ms IS NULL OR deadline_ms <= 0
    OR deadline_ms > session_expires_at_ms THEN
    RETURN QUERY SELECT 'invalid_request'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  -- Mode shape: check_prepare requires NULL plan digest, cutoff, expected
  -- merchant, reference and provider expiry; start requires the digest, cutoff and
  -- exact prepared merchant with NULL reference and provider expiry; check_exposure
  -- requires all of them from the held invocation and the exact private result.
  IF operation NOT IN ('check_prepare', 'start', 'check_exposure')
    OR (operation = 'check_prepare' AND (plan_digest IS NOT NULL OR send_by IS NOT NULL
      OR expected_merchant_account_id IS NOT NULL OR expected_provider_checkout_ref IS NOT NULL
      OR provider_session_expires_at IS NOT NULL))
    OR (operation = 'start' AND (plan_digest IS NULL OR plan_digest !~ '^[0-9a-f]{64}$'
      OR send_by IS NULL OR NOT isfinite(send_by) OR expected_merchant_account_id IS NULL
      OR expected_provider_checkout_ref IS NOT NULL OR provider_session_expires_at IS NOT NULL))
    OR (operation = 'check_exposure' AND (plan_digest IS NULL OR plan_digest !~ '^[0-9a-f]{64}$'
      OR send_by IS NULL OR NOT isfinite(send_by) OR expected_merchant_account_id IS NULL
      OR expected_provider_checkout_ref IS NULL OR octet_length(expected_provider_checkout_ref) NOT BETWEEN 1 AND 256
      OR provider_session_expires_at IS NULL OR NOT isfinite(provider_session_expires_at))) THEN
    RETURN QUERY SELECT 'invalid_request'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;

  -- (2) #1 shared configuration, then the actor resolution and deployment binding.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:configuration:' || bound_environment::text, 0));
  SELECT a.id, i.id INTO resolved_account, resolved_identity
    FROM public.auth_identities i
    INNER JOIN public.accounts a ON a.id = i.account_id
    WHERE i.provider = 'clerk' AND i.issuer = bound_issuer AND i.subject = bound_subject
      AND i.revoked_at IS NULL;
  IF resolved_account IS NULL
    OR resolved_account IS DISTINCT FROM requested_account_id
    OR NOT commerce_access.is_authorized_deployment(bound_environment, bound_deployment) THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  -- The current verified identity-policy version must match the authoritative
  -- identity policy under #1 in every mode (§1.3): a stale gateway observation
  -- cannot cross the locked SQL boundary.
  identity_version := commerce_access.active_identity_policy_version(bound_environment);
  IF identity_version IS NULL OR identity_version IS DISTINCT FROM verified_identity_policy_version THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  SELECT s.settings, p.id INTO active_settings, active_publication
    FROM public.active_config_publications a
    INNER JOIN public.config_publications p ON p.environment = a.environment AND p.id = a.publication_id
    INNER JOIN public.settings_versions s ON s.environment = p.environment AND s.id = p.settings_id
    WHERE a.environment = bound_environment;
  IF NOT FOUND OR active_settings IS NULL THEN
    RETURN QUERY SELECT 'unavailable'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;

  -- (3) the immutable checkout/buyer and selected route/founder lock keys with
  -- read-only lookups, then the #2 account rows in UUID order: buyer exclusive,
  -- distinct founder shared (§5.2 canonical order).
  SELECT c.id, c.state, c.expires_at, c.merchant_account_id, c.route_version_id, c.request_id,
      c.catalog_price_id, c.catalog_id, c.quoted_amount_minor, c.quoted_currency, cp.sku, cp.market,
      cv.environment AS catalog_environment, s.founder_account_id
    INTO target
    FROM public.checkouts c
    INNER JOIN public.catalog_prices cp ON cp.id = c.catalog_price_id AND cp.catalog_version_id = c.catalog_id
    INNER JOIN public.catalog_versions cv ON cv.id = cp.catalog_version_id
    INNER JOIN public.settlement_route_versions r ON r.environment = cv.environment AND r.id = c.route_version_id
    INNER JOIN public.seller_profiles s ON s.environment = r.environment AND s.id = r.seller_id
    WHERE c.id = start_checkout_dispatch.checkout_id AND c.request_id = checkout_request_id
      AND c.account_id = resolved_account;
  IF target.id IS NULL THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  founder_account := target.founder_account_id;
  IF founder_account IS DISTINCT FROM resolved_account THEN
    PERFORM a.id FROM public.accounts a
      WHERE a.id = resolved_account AND a.state = 'active' AND a.deleted_at IS NULL
      FOR UPDATE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'access_denied'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
    PERFORM a.id FROM public.accounts a
      WHERE a.id = founder_account AND a.state = 'active' AND a.deleted_at IS NULL
      FOR SHARE;
  ELSE
    PERFORM a.id FROM public.accounts a
      WHERE a.id = resolved_account AND a.state = 'active' AND a.deleted_at IS NULL
      FOR UPDATE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'access_denied'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
  END IF;
  -- The identity rows in primary-key order: the buyer's exact live identity, then
  -- the founder's qualifying identity selected deterministically by UUID; a
  -- founder that no longer qualifies denies (§5.2).
  PERFORM i.id FROM public.auth_identities i
    WHERE i.id = resolved_identity AND i.account_id = resolved_account AND i.revoked_at IS NULL
    FOR SHARE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  IF founder_account IS DISTINCT FROM resolved_account THEN
    -- No min(uuid) aggregate exists; the lowest active clerk identity id is
    -- selected with an ordered LIMIT instead.
    SELECT i.id INTO founder_identity
      FROM public.auth_identities i
      INNER JOIN public.privileged_role_assignments a ON a.environment = bound_environment
        AND a.account_id = founder_account AND a.role_kind = 'founder' AND a.revoked_at IS NULL
      WHERE i.account_id = founder_account AND i.provider = 'clerk' AND i.revoked_at IS NULL
      ORDER BY i.id LIMIT 1;
    IF founder_identity IS NULL THEN
      RETURN QUERY SELECT 'authority_unavailable'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
    PERFORM i.id FROM public.auth_identities i
      WHERE i.id = founder_identity AND i.revoked_at IS NULL
      FOR SHARE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'authority_unavailable'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
  END IF;

  -- (4) #3-#6: the eligibility/policy advisory locks and the sorted union of
  -- referenced qualification keys, reusing the admission discipline.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:eligibility:' || resolved_account::text, 0));
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:policy:' || resolved_account::text, 0));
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
      WHERE q.environment = bound_environment AND q.deployment_id = bound_deployment AND q.id = qual_id
      FOR SHARE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'offer_unavailable'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
  END LOOP;

  -- (5) post-wait rechecks: the buyer account, the live identity and the founder
  -- assignment are re-read after every lock wait (§5.2).
  IF NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = resolved_account
      AND a.state = 'active' AND a.deleted_at IS NULL)
    OR NOT EXISTS (SELECT 1 FROM public.auth_identities i WHERE i.id = resolved_identity
      AND i.account_id = resolved_account AND i.revoked_at IS NULL) THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  IF founder_account IS DISTINCT FROM resolved_account AND NOT EXISTS (
    SELECT 1 FROM public.privileged_role_assignments a
    WHERE a.environment = bound_environment AND a.account_id = founder_account
      AND a.role_kind = 'founder' AND a.revoked_at IS NULL) THEN
    RETURN QUERY SELECT 'authority_unavailable'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  IF NOT commerce_access.is_authorized_deployment(bound_environment, bound_deployment) THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;

  -- (6) the selected registry authority at #7: the immutable merchant/seller/route
  -- chain of the frozen price, locked in the shipped order, and the checkout and
  -- dispatch rows under the buyer #2 lock (§5.2).
  SELECT r.merchant_account_id, r.seller_id INTO chain
    FROM public.catalog_prices cp
    INNER JOIN public.settlement_route_versions r ON r.environment = bound_environment AND r.id = cp.route_version_id
    INNER JOIN public.seller_profiles seller ON seller.environment = r.environment AND seller.id = r.seller_id
    INNER JOIN public.payment_merchant_accounts m ON m.environment = r.environment AND m.id = r.merchant_account_id
    WHERE cp.id = target.catalog_price_id AND cp.route_version_id = target.route_version_id
      AND m.state = 'active' AND seller.state = 'active'
    FOR SHARE OF m, seller;
  IF NOT FOUND OR chain.merchant_account_id IS DISTINCT FROM target.merchant_account_id THEN
    RETURN QUERY SELECT 'offer_unavailable'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  -- The checkout and dispatch rows under the buyer #2 lock (§5.2 canonical order).
  PERFORM c.id FROM public.checkouts c
    WHERE c.id = start_checkout_dispatch.checkout_id
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'checkout_unresolved'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  SELECT d.* INTO pinned
    FROM public.checkout_dispatch_state d
    WHERE d.checkout_id = start_checkout_dispatch.checkout_id
    FOR UPDATE;
  IF pinned.checkout_id IS NULL THEN
    RETURN QUERY SELECT 'checkout_unresolved'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;

  -- (7) the mode bodies.
  IF operation = 'check_prepare' THEN
    -- Zero writes and no plan, start, provider send or URL: the ownership gate
    -- before private preparation (§5.1). A foreign or unauthorized target denies
    -- with zero fields; a payment or reference of any kind is not preparable.
    IF target.catalog_environment IS DISTINCT FROM bound_environment
      OR target.state IS DISTINCT FROM 'pending'
      OR pinned.dispatch_state IS DISTINCT FROM 'not_dispatched'
      OR EXISTS (SELECT 1 FROM public.checkouts c WHERE c.id = start_checkout_dispatch.checkout_id
        AND c.provider_checkout_ref IS NOT NULL)
      OR pinned.provider_checkout_ref IS NOT NULL
      OR EXISTS (SELECT 1 FROM public.payments p WHERE p.checkout_id = start_checkout_dispatch.checkout_id) THEN
      RETURN QUERY SELECT 'checkout_unavailable'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
    -- The live predicate's durable SQL portion: Gate 1 through the startup binding
    -- with the frozen market/SKU (§1.3/§5.1.1).
    FOR gate_one_row IN
      SELECT * FROM policy_access.verify_purchase_admission(
        bound_environment, bound_deployment, bound_issuer,
        bound_provider_max_session_age_ms, bound_provider_activity_qualified, bound_provider_token_lifetime_ms,
        bound_subject, target.market, target.sku)
    LOOP
      gate_one_rows := gate_one_rows + 1;
      gate_one := gate_one_row;
    END LOOP;
    IF gate_one_rows <> 1 OR gate_one.outcome IS DISTINCT FROM 'admitted'
      OR gate_one.account_id IS DISTINCT FROM resolved_account THEN
      IF gate_one_rows = 1 AND gate_one.outcome IN ('stale_policy', 'acceptance_required', 'eligibility_required',
        'market_unavailable', 'policy_unavailable', 'scope_unavailable', 'scope_mismatch') THEN
        RETURN QUERY SELECT gate_one.outcome::text, pinned.dispatch_state, NULL::uuid;
        RETURN;
      END IF;
      RETURN QUERY SELECT 'unavailable'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
    -- The account-wide checks: an active pass blocks, and the pending check
    -- excludes only this candidate checkout (§1.3).
    IF EXISTS (
      SELECT 1 FROM public.access_grants g
      WHERE g.account_id = resolved_account AND g.state = 'granted'
        AND g.starts_at <= now_ts AND now_ts < g.ends_at) THEN
      RETURN QUERY SELECT 'active_pass'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.checkouts c
      WHERE c.account_id = resolved_account AND c.state = 'pending'
        AND c.id IS DISTINCT FROM start_checkout_dispatch.checkout_id) THEN
      RETURN QUERY SELECT 'pending_checkout'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
    -- Live checkout pause/release authority through its owning fail-closed
    -- predicate; unknown or stale authority fails closed (§1.3).
    IF NOT EXISTS (SELECT 1 FROM commerce_access.activation_controls_allow(bound_environment, resolved_account)
      WHERE allowed) THEN
      RETURN QUERY SELECT 'authority_unavailable'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
    -- Live quote time with a fresh database clock read after the final waits (the
    -- verifier's own preflight enforces the stricter TTL floor).
    now_ts := clock_timestamp();
    IF target.expires_at <= now_ts THEN
      RETURN QUERY SELECT 'checkout_unavailable'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'allowed'::text, pinned.dispatch_state, chain.merchant_account_id;
    RETURN;
  END IF;

  IF operation = 'start' THEN
    -- The final locked decision followed by confirmed commit is the linearization
    -- point for admission to dispatch (§1.3 start admission). Rechecks after every
    -- wait use the fresh database clock: session expiry, operation deadline, quote
    -- expiry and the plan cutoff are checked separately; at equality an expired
    -- deadline, cutoff or quote denies start.
    IF target.catalog_environment IS DISTINCT FROM bound_environment
      OR target.state IS DISTINCT FROM 'pending'
      OR pinned.dispatch_state IS DISTINCT FROM 'not_dispatched'
      OR pinned.provider_checkout_ref IS NOT NULL
      OR EXISTS (SELECT 1 FROM public.checkouts c WHERE c.id = start_checkout_dispatch.checkout_id
        AND c.provider_checkout_ref IS NOT NULL)
      OR EXISTS (SELECT 1 FROM public.payments p WHERE p.checkout_id = start_checkout_dispatch.checkout_id) THEN
      RETURN QUERY SELECT 'checkout_unavailable'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
    IF expected_merchant_account_id IS DISTINCT FROM chain.merchant_account_id
      OR pinned.start_invocation_id IS NOT NULL THEN
      RETURN QUERY SELECT 'checkout_unavailable'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
    -- Zero prior start: a legacy row with no complete start tuple can never start,
    -- and an already-started row cannot start again (§5.1 start binding).
    IF pinned.start_invocation_id IS NOT NULL THEN
      RETURN QUERY SELECT 'checkout_unavailable'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
    -- The live predicate's durable SQL portion reruns under the held locks, and
    -- the acceptance evidence ID is captured for the start provenance (§5.1.1).
    FOR gate_one_row IN
      SELECT * FROM policy_access.verify_purchase_admission(
        bound_environment, bound_deployment, bound_issuer,
        bound_provider_max_session_age_ms, bound_provider_activity_qualified, bound_provider_token_lifetime_ms,
        bound_subject, target.market, target.sku)
    LOOP
      gate_one_rows := gate_one_rows + 1;
      gate_one := gate_one_row;
    END LOOP;
    IF gate_one_rows <> 1 OR gate_one.outcome IS DISTINCT FROM 'admitted'
      OR gate_one.account_id IS DISTINCT FROM resolved_account
      OR gate_one.acceptance_id IS NULL THEN
      IF gate_one_rows = 1 AND gate_one.outcome IN ('stale_policy', 'acceptance_required', 'eligibility_required',
        'market_unavailable', 'policy_unavailable', 'scope_unavailable', 'scope_mismatch') THEN
        RETURN QUERY SELECT gate_one.outcome::text, pinned.dispatch_state, NULL::uuid;
        RETURN;
      END IF;
      RETURN QUERY SELECT 'unavailable'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.access_grants g
      WHERE g.account_id = resolved_account AND g.state = 'granted'
        AND g.starts_at <= now_ts AND now_ts < g.ends_at) THEN
      RETURN QUERY SELECT 'active_pass'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.checkouts c
      WHERE c.account_id = resolved_account AND c.state = 'pending'
        AND c.id IS DISTINCT FROM start_checkout_dispatch.checkout_id) THEN
      RETURN QUERY SELECT 'pending_checkout'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM commerce_access.activation_controls_allow(bound_environment, resolved_account)
      WHERE allowed) THEN
      RETURN QUERY SELECT 'authority_unavailable'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
    -- All time limits are checked after the waits with a fresh database clock,
    -- separately: the original deadline and verified session expiry on the integer
    -- transport clock, the frozen quote expiry and the plan cutoff as instants. At
    -- equality an expired deadline, cutoff or quote denies start (§5.1).
    now_ts := clock_timestamp();
    now_ms := (floor(extract(epoch from now_ts) * 1000))::bigint;
    IF target.expires_at <= now_ts
      OR send_by <= now_ts
      OR deadline_ms <= now_ms
      OR session_expires_at_ms <= now_ms THEN
      RETURN QUERY SELECT 'checkout_unavailable'::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;
    -- The start transition atomically pins the session expiry, operation deadline
    -- and send cutoff with the start instant, checkout/request, invocation, plan
    -- digest, actor identity row, bound deployment, effective publication UUID,
    -- identity-policy version and current acceptance evidence ID (§5.1).
    UPDATE public.checkout_dispatch_state d
      SET dispatch_state = 'dispatch_started_uncertain',
          start_invocation_id = invocation_id,
          start_at = now_ts,
          plan_digest = start_checkout_dispatch.plan_digest,
          actor_identity_id = resolved_identity,
          bound_deployment = start_checkout_dispatch.bound_deployment,
          start_publication_id = active_publication,
          identity_policy_version = verified_identity_policy_version,
          acceptance_evidence_id = gate_one.acceptance_id,
          session_expires_at_ms = start_checkout_dispatch.session_expires_at_ms,
          deadline_ms = start_checkout_dispatch.deadline_ms,
          send_by = start_checkout_dispatch.send_by,
          updated_at = now_ts
      WHERE d.checkout_id = start_checkout_dispatch.checkout_id;
    RETURN QUERY SELECT 'recorded'::text, 'dispatch_started_uncertain'::text, NULL::uuid;
    RETURN;
  END IF;

  -- operation = 'check_exposure': the zero-write disclosure gate after the
  -- confirmed reference persistence (§5.1). It requires the pending dispatched
  -- checkout, the same actor/start tuple, the request record and the exact
  -- confirmed dispatched reference on both rows, and rechecks the current
  -- publication/binding generation and every clock bound. Elapsed send_by alone
  -- does not preclude disclosure of an already created session.
  IF pinned.dispatch_state IS DISTINCT FROM 'dispatched'
    OR pinned.provider_checkout_ref IS DISTINCT FROM expected_provider_checkout_ref
    OR target.state IS DISTINCT FROM 'pending'
    OR (SELECT c.provider_checkout_ref FROM public.checkouts c
        WHERE c.id = start_checkout_dispatch.checkout_id) IS DISTINCT FROM expected_provider_checkout_ref THEN
    RETURN QUERY SELECT 'checkout_unresolved'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  IF pinned.start_invocation_id IS DISTINCT FROM invocation_id
    OR pinned.plan_digest IS DISTINCT FROM plan_digest
    OR pinned.actor_identity_id IS DISTINCT FROM resolved_identity
    OR pinned.bound_deployment IS DISTINCT FROM bound_deployment
    OR pinned.start_publication_id IS DISTINCT FROM active_publication
    OR pinned.identity_policy_version IS DISTINCT FROM verified_identity_policy_version
    OR pinned.session_expires_at_ms IS DISTINCT FROM session_expires_at_ms
    OR pinned.deadline_ms IS DISTINCT FROM deadline_ms
    OR pinned.send_by IS DISTINCT FROM send_by
    OR pinned.start_publication_id IS NULL THEN
    RETURN QUERY SELECT 'checkout_unresolved'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  -- The committed request record with its exact deadline and scope digest must
  -- back this disclosure (§5.2).
  IF NOT EXISTS (
    SELECT 1 FROM commerce_access.dodo_dispatch_requests request
    WHERE request.checkout_id = start_checkout_dispatch.checkout_id
      AND request.invocation_id = start_checkout_dispatch.invocation_id
      AND request.plan_digest = start_checkout_dispatch.plan_digest
      AND request.deadline_ms = start_checkout_dispatch.deadline_ms
      AND request.merchant_account_id = expected_merchant_account_id) THEN
    RETURN QUERY SELECT 'checkout_unresolved'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  -- Clocks rechecked after the waits with a fresh database clock: the original
  -- deadline and session expiry on the integer transport clock, the frozen quote
  -- expiry and the qualified provider session expiry as instants. Elapsed send_by
  -- alone does not preclude disclosure of an already created session (§5.1).
  now_ts := clock_timestamp();
  now_ms := (floor(extract(epoch from now_ts) * 1000))::bigint;
  IF deadline_ms <= now_ms
    OR session_expires_at_ms <= now_ms
    OR target.expires_at <= now_ts
    OR provider_session_expires_at <= now_ts THEN
    RETURN QUERY SELECT 'checkout_unresolved'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  -- The original pinned publication must remain the active publication, and the
  -- merchant binding must still be provisioned for the bound deployment (§1.3
  -- disclosure predicate; a new publication UUID causes conservative denial even
  -- if the terms appear unchanged).
  IF (SELECT a.publication_id FROM public.active_config_publications a
      WHERE a.environment = bound_environment) IS DISTINCT FROM pinned.start_publication_id
    OR NOT commerce_access.has_provisioned_merchant_binding(bound_environment, bound_deployment,
      expected_merchant_account_id) THEN
    RETURN QUERY SELECT 'binding_changed'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  -- The live predicate's durable SQL portion reruns under the held locks with the
  -- frozen market/SKU and the account-wide active-pass exclusion (§1.3).
  FOR gate_one_row IN
    SELECT * FROM policy_access.verify_purchase_admission(
      bound_environment, bound_deployment, bound_issuer,
      bound_provider_max_session_age_ms, bound_provider_activity_qualified, bound_provider_token_lifetime_ms,
      bound_subject, target.market, target.sku)
  LOOP
    gate_one_rows := gate_one_rows + 1;
    gate_one := gate_one_row;
  END LOOP;
  IF gate_one_rows <> 1 OR gate_one.outcome IS DISTINCT FROM 'admitted'
    OR gate_one.account_id IS DISTINCT FROM resolved_account THEN
    RETURN QUERY SELECT 'checkout_unresolved'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  -- Live checkout pause/release authority through its owning fail-closed predicate;
  -- the disclosure predicate checks current identity, acceptance, publication and
  -- credential/route authority, not the account-wide admission checks (§1.3).
  IF NOT EXISTS (SELECT 1 FROM commerce_access.activation_controls_allow(bound_environment, resolved_account)
    WHERE allowed) THEN
    RETURN QUERY SELECT 'authority_unavailable'::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  RETURN QUERY SELECT 'allowed'::text, pinned.dispatch_state, NULL::uuid;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.start_checkout_dispatch(public.governance_environment, text, text, bigint, boolean, bigint, text, uuid, uuid, uuid, uuid, text, text, bigint, bigint, timestamptz, text, uuid, text, timestamptz)
  FROM PUBLIC, resume_provider_verifier;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.start_checkout_dispatch(public.governance_environment, text, text, bigint, boolean, bigint, text, uuid, uuid, uuid, uuid, text, text, bigint, bigint, timestamptz, text, uuid, text, timestamptz)
  TO resume_commerce_runtime;
--> statement-breakpoint
-- §5.2: the sole verifier writer for the one-use dispatch request evidence. The
-- definer derives session_user and its sole verifier role, live deployment and
-- evidence class from dodo_scope(); arguments cannot supply authority. An existing
-- row, an uncertain start acknowledgment, an uncertain evidence acknowledgment, a
-- lost connection and a restarted process supply zero send permits.
CREATE FUNCTION commerce_access.record_dodo_dispatch_request(checkout_id uuid, request jsonb)
RETURNS TABLE (outcome text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  scope commerce_access.provider_verifier_logins;
  target record;
  pinned record;
  request_row record;
  chain record;
  projection record;
  buyer_account uuid;
  founder_account uuid;
  founder_identity uuid;
  actor_identity uuid;
  expected_keys text[] := ARRAY['invocationId','startAtUtc','planDigest','sendByUtc','deadlineMs',
    'publicationId','bindingGeneration','scopeVersion','scopeDigest','encodingVersion','providerOrigin',
    'method','path','idempotencyKey','providerProductRef','ttlMinutes','returnUrlBase','providerRequestDigest'];
  key_count integer;
  sample timestamptz;
  encoded_body text;
  body_digest_input text;
  start_ms bigint;
  now_ms bigint;
  reconstructed text;
BEGIN
  -- A clean READ COMMITTED transaction opened after the pinned start instant, with
  -- no write ID assigned on entry: the producer's unassigned-transaction guard.
  IF current_setting('transaction_isolation') <> 'read committed'
    OR pg_current_xact_id_if_assigned() IS NOT NULL
    OR checkout_id IS NULL OR jsonb_typeof(request) IS DISTINCT FROM 'object'
    OR octet_length(request::text) > 16384 THEN
    RETURN QUERY SELECT 'invalid_request'::text;
    RETURN;
  END IF;
  SELECT count(*) INTO key_count FROM jsonb_object_keys(request);
  IF key_count <> 18 OR EXISTS (SELECT 1 FROM jsonb_object_keys(request) key
      WHERE NOT (key = ANY (expected_keys))) THEN
    RETURN QUERY SELECT 'invalid_request'::text;
    RETURN;
  END IF;
  -- Closed shape: canonical UUID/time/digest/enum fields, two JSON integer 1
  -- versions, exact integral deadline and TTL in their ranges, a positive canonical
  -- decimal binding generation, the reviewed HTTPS origin and the startup-validated
  -- return base with no user info, query, fragment or checkout token.
  IF jsonb_typeof(request->'invocationId') IS DISTINCT FROM 'string'
    OR jsonb_typeof(request->'startAtUtc') IS DISTINCT FROM 'string'
    OR jsonb_typeof(request->'planDigest') IS DISTINCT FROM 'string'
    OR jsonb_typeof(request->'sendByUtc') IS DISTINCT FROM 'string'
    OR jsonb_typeof(request->'deadlineMs') IS DISTINCT FROM 'number'
    OR jsonb_typeof(request->'publicationId') IS DISTINCT FROM 'string'
    OR jsonb_typeof(request->'bindingGeneration') IS DISTINCT FROM 'string'
    OR jsonb_typeof(request->'scopeVersion') IS DISTINCT FROM 'number'
    OR jsonb_typeof(request->'scopeDigest') IS DISTINCT FROM 'string'
    OR jsonb_typeof(request->'encodingVersion') IS DISTINCT FROM 'number'
    OR jsonb_typeof(request->'providerOrigin') IS DISTINCT FROM 'string'
    OR jsonb_typeof(request->'method') IS DISTINCT FROM 'string'
    OR jsonb_typeof(request->'path') IS DISTINCT FROM 'string'
    OR jsonb_typeof(request->'idempotencyKey') IS DISTINCT FROM 'string'
    OR jsonb_typeof(request->'providerProductRef') IS DISTINCT FROM 'string'
    OR jsonb_typeof(request->'ttlMinutes') IS DISTINCT FROM 'number'
    OR jsonb_typeof(request->'returnUrlBase') IS DISTINCT FROM 'string'
    OR jsonb_typeof(request->'providerRequestDigest') IS DISTINCT FROM 'string'
    OR (request->>'invocationId')::uuid IS NULL
    OR (request->>'publicationId')::uuid IS NULL
    OR request->>'planDigest' !~ '^[0-9a-f]{64}$'
    OR request->>'scopeDigest' !~ '^[0-9a-f]{64}$'
    OR request->>'providerRequestDigest' !~ '^[0-9a-f]{64}$'
    OR request->>'bindingGeneration' !~ '^[1-9][0-9]{0,18}$'
    OR request->'scopeVersion' <> to_jsonb(1)
    OR request->'encodingVersion' <> to_jsonb(1)
    OR (request->>'deadlineMs')::numeric <> trunc((request->>'deadlineMs')::numeric)
    OR (request->>'deadlineMs')::numeric <= 0
    OR (request->>'deadlineMs')::numeric > 9223372036854775807
    OR (request->>'ttlMinutes')::numeric <> trunc((request->>'ttlMinutes')::numeric)
    OR (request->>'ttlMinutes')::numeric NOT BETWEEN 15 AND 1440
    OR request->>'method' IS DISTINCT FROM 'POST'
    OR request->>'path' IS DISTINCT FROM '/checkouts'
    OR request->>'providerOrigin' NOT LIKE 'https://%'
    OR octet_length(request->>'providerOrigin') NOT BETWEEN 8 AND 256
    OR request->>'returnUrlBase' NOT LIKE 'https://%'
    OR octet_length(request->>'returnUrlBase') > 2048
    OR position('?' in request->>'returnUrlBase') <> 0
    OR position('#' in request->>'returnUrlBase') <> 0
    OR position('@' in request->>'returnUrlBase') <> 0
    OR octet_length(request->>'providerProductRef') NOT BETWEEN 1 AND 256 THEN
    RETURN QUERY SELECT 'invalid_request'::text;
    RETURN;
  END IF;

  scope := commerce_access.dodo_scope();
  IF scope.login_name IS NULL THEN
    RETURN QUERY SELECT 'access_denied'::text;
    RETURN;
  END IF;

  -- The pre-lock producer read: the shipped checkout_create target and the whole
  -- candidate projection, before any row lock that assigns a transaction ID (§5.2).
  SELECT t.checkout_request_id, t.merchant_account_id, t.route_version_id, t.catalog_price_id,
      t.amount_minor, t.currency, t.provider_product_ref, t.quote_expires_at_utc,
      t.dispatch_updated_at_utc, t.binding_generation, t.publication_id
    INTO target
    FROM commerce_access.read_dodo_invocation_target_0018('checkout_create', record_dodo_dispatch_request.checkout_id) t;
  IF target.checkout_request_id IS NULL THEN
    RETURN QUERY SELECT 'access_denied'::text;
    RETURN;
  END IF;

  -- The canonical lock order for the evidence command (§5.2): #1 shared, the buyer
  -- and founder #2 account rows in UUID order (buyer exclusive, distinct founder
  -- shared), their identity rows in primary-key order, then the verifier-side #7
  -- order - the login binding and consumed deployment approval, the candidate
  -- merchant rows in UUID order, the keysets and bindings in primary-key order, and
  -- finally the checkout and dispatch rows with any existing request record. The
  -- lock keys are identified first with read-only lookups.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:configuration:' || scope.environment::text, 0));
  SELECT c.account_id, d.actor_identity_id, s.founder_account_id
    INTO buyer_account, actor_identity, founder_account
    FROM public.checkouts c
    JOIN public.checkout_dispatch_state d ON d.checkout_id = c.id
    JOIN public.settlement_route_versions r ON r.environment = scope.environment AND r.id = c.route_version_id
    JOIN public.seller_profiles s ON s.environment = r.environment AND s.id = r.seller_id
    WHERE c.id = record_dodo_dispatch_request.checkout_id;
  IF buyer_account IS NULL OR actor_identity IS NULL THEN
    RETURN QUERY SELECT 'access_denied'::text;
    RETURN;
  END IF;
  IF founder_account IS NOT DISTINCT FROM buyer_account THEN founder_account := NULL; END IF;
  IF founder_account IS NOT NULL AND founder_account < buyer_account THEN
    PERFORM 1 FROM public.accounts a WHERE a.id = founder_account AND a.state = 'active' AND a.deleted_at IS NULL FOR SHARE;
  END IF;
  PERFORM 1 FROM public.accounts a
    WHERE a.id = buyer_account AND a.state = 'active' AND a.deleted_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'access_denied'::text;
    RETURN;
  END IF;
  IF founder_account IS NOT NULL AND founder_account > buyer_account THEN
    PERFORM 1 FROM public.accounts a WHERE a.id = founder_account AND a.state = 'active' AND a.deleted_at IS NULL FOR SHARE;
  END IF;
  IF founder_account IS NOT NULL THEN
    SELECT i.id INTO founder_identity
      FROM public.auth_identities i
      INNER JOIN public.privileged_role_assignments a ON a.environment = scope.environment
        AND a.account_id = founder_account AND a.role_kind = 'founder' AND a.revoked_at IS NULL
      WHERE i.account_id = founder_account AND i.provider = 'clerk' AND i.revoked_at IS NULL
      ORDER BY i.id LIMIT 1;
    IF founder_identity IS NULL THEN
      RETURN QUERY SELECT 'binding_changed'::text;
      RETURN;
    END IF;
  END IF;
  IF founder_identity IS NOT NULL AND founder_identity < actor_identity THEN
    PERFORM 1 FROM public.auth_identities i WHERE i.id = founder_identity AND i.revoked_at IS NULL FOR SHARE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'binding_changed'::text;
      RETURN;
    END IF;
  END IF;
  PERFORM 1 FROM public.auth_identities i
    WHERE i.id = actor_identity AND i.revoked_at IS NULL
    FOR SHARE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'access_denied'::text;
    RETURN;
  END IF;
  IF founder_identity IS NOT NULL AND founder_identity >= actor_identity THEN
    PERFORM 1 FROM public.auth_identities i WHERE i.id = founder_identity AND i.revoked_at IS NULL FOR SHARE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'binding_changed'::text;
      RETURN;
    END IF;
  END IF;
  PERFORM 1 FROM commerce_access.provider_verifier_logins login
    WHERE login.login_name = scope.login_name AND login.enabled
    FOR SHARE;
  PERFORM 1 FROM public.config_bootstrap_approvals approval
    WHERE approval.environment = scope.environment AND approval.deployment_id = scope.deployment_id
      AND approval.revoked_at IS NULL
    FOR SHARE;
  PERFORM 1 FROM public.payment_merchant_accounts m
    WHERE m.environment = scope.environment AND m.provider = 'dodo'
      AND m.state IN ('active','drain_only')
      AND commerce_access.dodo_route_approved(scope.environment, scope.deployment_id, m.id, NULL)
    ORDER BY m.id
    FOR SHARE;
  PERFORM 1 FROM commerce_access.provider_webhook_keysets k
    WHERE k.environment = scope.environment
    ORDER BY k.merchant_account_id, k.generation
    FOR SHARE;
  PERFORM 1 FROM commerce_access.provider_merchant_bindings b
    WHERE b.environment = scope.environment
    ORDER BY b.merchant_account_id, b.generation
    FOR SHARE;

  SELECT c.id, c.account_id, c.state, c.request_id, c.merchant_account_id, c.route_version_id,
      c.catalog_price_id, c.catalog_id, c.quoted_amount_minor, c.quoted_currency, c.expires_at,
      d.dispatch_state, d.provider_checkout_ref, d.start_invocation_id, d.start_at, d.plan_digest,
      d.actor_identity_id, d.bound_deployment, d.start_publication_id, d.identity_policy_version,
      d.acceptance_evidence_id, d.session_expires_at_ms, d.deadline_ms, d.send_by
    INTO request_row
    FROM public.checkouts c
    JOIN public.checkout_dispatch_state d ON d.checkout_id = c.id
    WHERE c.id = record_dodo_dispatch_request.checkout_id
    FOR UPDATE OF c, d;
  IF request_row.id IS NULL THEN
    RETURN QUERY SELECT 'access_denied'::text;
    RETURN;
  END IF;
  PERFORM 1 FROM commerce_access.dodo_dispatch_requests existing
    WHERE existing.checkout_id = record_dodo_dispatch_request.checkout_id
    FOR UPDATE;

  -- The single fresh clock sample materialized in the last validation statement,
  -- after all authority and checkout/request lock waits (§5.2): the complete
  -- authoritative projection is recomputed from scratch with this sample and must
  -- match the locked candidate key set and the supplied scope digest.
  sample := clock_timestamp();
  SELECT * INTO projection FROM commerce_access.dodo_checkout_scope(sample);
  IF projection.publication_id IS NULL
    OR projection.candidate_keys IS NULL
    OR (SELECT count(*) FROM unnest(projection.candidate_keys) k
        WHERE k IN (SELECT m.id FROM public.payment_merchant_accounts m
          WHERE m.environment = scope.environment AND m.provider = 'dodo'
            AND m.state IN ('active','drain_only')
            AND commerce_access.dodo_route_approved(scope.environment, scope.deployment_id, m.id, NULL)))
      IS DISTINCT FROM array_length(projection.candidate_keys, 1)
    OR projection.scope_digest IS DISTINCT FROM request->>'scopeDigest'
    OR projection.publication_id::text IS DISTINCT FROM request->>'publicationId'
    OR NOT (request_row.merchant_account_id = ANY (projection.candidate_keys))
    OR projection.publication_id IS DISTINCT FROM request_row.start_publication_id THEN
    RETURN QUERY SELECT 'binding_changed'::text;
    RETURN;
  END IF;

  -- The durable SQL checks (§1.3/§5.2): the committed start with its exact pins,
  -- the frozen catalog, route and economic pins, and the exact invocation binding.
  now_ms := (floor(extract(epoch from sample) * 1000))::bigint;
  start_ms := (floor(extract(epoch from request_row.start_at) * 1000))::bigint;
  IF request_row.state IS DISTINCT FROM 'pending'
    OR request_row.dispatch_state IS DISTINCT FROM 'dispatch_started_uncertain'
    OR request_row.provider_checkout_ref IS NOT NULL
    OR EXISTS (SELECT 1 FROM public.payments p WHERE p.checkout_id = record_dodo_dispatch_request.checkout_id)
    OR request_row.start_invocation_id IS DISTINCT FROM (request->>'invocationId')::uuid
    OR request_row.plan_digest IS DISTINCT FROM request->>'planDigest'
    OR request_row.bound_deployment IS DISTINCT FROM scope.deployment_id
    OR request_row.start_publication_id IS DISTINCT FROM (request->>'publicationId')::uuid
    OR request_row.deadline_ms IS DISTINCT FROM (request->>'deadlineMs')::bigint
    OR request_row.session_expires_at_ms IS NULL
    OR request_row.session_expires_at_ms < request_row.deadline_ms
    OR request_row.send_by IS DISTINCT FROM (request->>'sendByUtc')::timestamptz
    OR to_char(request_row.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') IS DISTINCT FROM request->>'startAtUtc'
    OR start_ms > now_ms
    OR (request->>'deadlineMs')::bigint <= now_ms
    OR request_row.expires_at <= sample
    OR request_row.send_by <= sample THEN
    RETURN QUERY SELECT 'expired'::text;
    RETURN;
  END IF;
  -- The frozen economic chain: the SQL target's catalog, route and amount/currency
  -- pins against the locked durable chain, and the exact selected merchant.
  SELECT r.merchant_account_id, r.seller_id, cp.provider_price_ref, cp.amount_minor, cp.currency
    INTO chain
    FROM public.catalog_prices cp
    INNER JOIN public.settlement_route_versions r ON r.environment = scope.environment AND r.id = cp.route_version_id
    INNER JOIN public.seller_profiles seller ON seller.environment = r.environment AND seller.id = r.seller_id
    INNER JOIN public.payment_merchant_accounts m ON m.environment = r.environment AND m.id = r.merchant_account_id
    WHERE cp.id = request_row.catalog_price_id AND cp.route_version_id = request_row.route_version_id
      AND cp.catalog_version_id = request_row.catalog_id
      AND cp.amount_minor = request_row.quoted_amount_minor AND cp.currency = request_row.quoted_currency
      AND m.state = 'active' AND seller.state = 'active'
    FOR SHARE OF m, seller;
  IF NOT FOUND
    OR chain.merchant_account_id IS DISTINCT FROM request_row.merchant_account_id
    OR chain.provider_price_ref IS DISTINCT FROM request->>'providerProductRef'
    OR chain.merchant_account_id IS DISTINCT FROM target.merchant_account_id
    OR target.route_version_id IS DISTINCT FROM request_row.route_version_id
    OR target.catalog_price_id IS DISTINCT FROM request_row.catalog_price_id
    OR target.amount_minor IS DISTINCT FROM request_row.quoted_amount_minor
    OR target.currency IS DISTINCT FROM request_row.quoted_currency
    OR target.publication_id::text IS DISTINCT FROM request->>'publicationId'
    OR target.binding_generation::text IS DISTINCT FROM request->>'bindingGeneration' THEN
    RETURN QUERY SELECT 'binding_changed'::text;
    RETURN;
  END IF;
  -- The binding generation pin against the live selected candidate.
  IF EXISTS (
    SELECT 1 FROM commerce_access.provider_merchant_bindings b
    WHERE b.environment = scope.environment AND b.deployment_id = scope.deployment_id
      AND b.merchant_account_id = request_row.merchant_account_id
      AND b.evidence_class = scope.evidence_class AND b.revoked_at IS NULL
      AND b.generation::text IS DISTINCT FROM request->>'bindingGeneration') THEN
    RETURN QUERY SELECT 'binding_changed'::text;
    RETURN;
  END IF;

  -- The canonical minimum reconstructable representation (§5.2): the frozen v1
  -- checkout body rebuilt from the stored derivation inputs must match the exact
  -- byte buffer that reaches the fixture transport and the Topic 7.8 SHA-256
  -- digest over [origin, method, path, encodedBody, idempotencyKey]. jsonb
  -- reorders keys and its ::text adds spaces, so the compact shipped field
  -- order (product_id, quantity, confirm, ttl_minutes, success_url, cancel_url,
  -- metadata) is rebuilt by explicit concatenation with to_jsonb for the
  -- string escaping only.
  reconstructed := '{"product_id":' || to_jsonb(request->>'providerProductRef')::text
    || ',"quantity":1,"confirm":false,"ttl_minutes":' || (request->>'ttlMinutes')::int::text
    || ',"success_url":' || to_jsonb(request->>'returnUrlBase' || '/checkout/'
      || record_dodo_dispatch_request.checkout_id::text || '/success')::text
    || ',"cancel_url":' || to_jsonb(request->>'returnUrlBase' || '/checkout/'
      || record_dodo_dispatch_request.checkout_id::text || '/cancel')::text
    || ',"metadata":{"checkout_id":' || to_jsonb(record_dodo_dispatch_request.checkout_id::text)::text || '}}';
  -- The canonical durable input is bounded and no URL regeneration from current
  -- settings is permitted.
  IF octet_length(reconstructed) > 8192
    OR request->>'idempotencyKey' IS DISTINCT FROM 'checkout:' || record_dodo_dispatch_request.checkout_id::text THEN
    RETURN QUERY SELECT 'invalid_request'::text;
    RETURN;
  END IF;
  body_digest_input := commerce_access.canonical_publication_json(jsonb_build_array(
    request->>'providerOrigin', request->>'method', request->>'path', reconstructed, request->>'idempotencyKey'));
  IF encode(sha256(convert_to(body_digest_input, 'UTF8')), 'hex') IS DISTINCT FROM request->>'providerRequestDigest' THEN
    RETURN QUERY SELECT 'invalid_request'::text;
    RETURN;
  END IF;
  -- The TTL fit at the fresh sample: now + attempt budget + TTL must not exceed the
  -- frozen quote expiry (the shipped create-time recheck, §3.2).
  IF sample + make_interval(mins => (request->>'ttlMinutes')::int)
      + make_interval(secs => ((projection.operations->>'providerAttemptMs')::numeric / 1000.0)) > request_row.expires_at THEN
    RETURN QUERY SELECT 'expired'::text;
    RETURN;
  END IF;

  -- The unique checkout key with no upsert: an existing row is already_recorded and
  -- never a substitute send permit (§5.2 boundary table).
  IF EXISTS (SELECT 1 FROM commerce_access.dodo_dispatch_requests existing
      WHERE existing.checkout_id = record_dodo_dispatch_request.checkout_id) THEN
    RETURN QUERY SELECT 'already_recorded'::text;
    RETURN;
  END IF;
  INSERT INTO commerce_access.dodo_dispatch_requests (
    checkout_id, invocation_id, start_at, plan_digest, send_by, deadline_ms, publication_id,
    binding_generation, scope_version, scope_digest, encoding_version, provider_origin, method, path,
    idempotency_key, provider_product_ref, ttl_minutes, return_url_base, provider_request_digest,
    merchant_account_id)
  VALUES (
    record_dodo_dispatch_request.checkout_id, (request->>'invocationId')::uuid,
    (request->>'startAtUtc')::timestamptz, request->>'planDigest', (request->>'sendByUtc')::timestamptz,
    (request->>'deadlineMs')::bigint, (request->>'publicationId')::uuid, (request->>'bindingGeneration')::bigint,
    1, request->>'scopeDigest', 1, request->>'providerOrigin', request->>'method', request->>'path',
    request->>'idempotencyKey', request->>'providerProductRef', (request->>'ttlMinutes')::int,
    request->>'returnUrlBase', request->>'providerRequestDigest', request_row.merchant_account_id);
  RETURN QUERY SELECT 'recorded'::text;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.record_dodo_dispatch_request(uuid, jsonb)
  FROM PUBLIC, resume_commerce_runtime;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.record_dodo_dispatch_request(uuid, jsonb) TO resume_provider_verifier;
--> statement-breakpoint
-- §5.2: the final locked authorization. The prior guarded branches keep their
-- owner-private STABLE implementation; the new VOLATILE dispatcher adds the
-- checkout_send branch that takes the canonical lock order, recomputes the fresh
-- full projection with a post-wait clock sample, compares it with the immutable
-- scope digest of the committed evidence row, and checks the exact start/evidence
-- pins, actor binding, deadline and SQL-validated target against the locked
-- catalog, route and economic pins. The last locked validation statement of the
-- successfully completed command linearizes database authorization.
ALTER FUNCTION commerce_access.read_dodo_invocation_target(text, uuid) RENAME TO read_dodo_invocation_target_0018;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.read_dodo_invocation_target_0018(text, uuid)
  FROM PUBLIC, resume_commerce_runtime, resume_provider_verifier;
--> statement-breakpoint
CREATE FUNCTION commerce_access.read_dodo_invocation_target(target_kind text, local_id uuid)
RETURNS TABLE (kind text, merchant_account_id uuid, provider_checkout_ref text, provider_transaction_ref text,
  checkout_request_id uuid, route_version_id uuid, catalog_price_id uuid, amount_minor bigint, currency char(3),
  provider_product_ref text, quote_expires_at_utc text, dispatch_updated_at_utc text, binding_generation bigint,
  publication_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  scope commerce_access.provider_verifier_logins;
  request_row record;
  projection record;
  chain record;
  final_buyer_account uuid;
  final_founder_account uuid;
  final_founder_identity uuid;
  final_actor_identity uuid;
  sample timestamptz;
  now_ms bigint;
BEGIN
  -- The guarded prior branches keep their owner-private STABLE implementation and
  -- their read-only entry guards (READ COMMITTED, no assigned transaction ID).
  IF target_kind IS DISTINCT FROM 'checkout_send' THEN
    IF current_setting('transaction_isolation') <> 'read committed' OR pg_current_xact_id_if_assigned() IS NOT NULL THEN
      RETURN;
    END IF;
    RETURN QUERY SELECT * FROM commerce_access.read_dodo_invocation_target_0018(target_kind, local_id);
    RETURN;
  END IF;

  -- The checkout_send branch: a separate clean READ COMMITTED transaction whose
  -- entry has not yet assigned a transaction ID, before acquiring locks (§5.2).
  IF current_setting('transaction_isolation') <> 'read committed' OR pg_current_xact_id_if_assigned() IS NOT NULL
    OR local_id IS NULL THEN
    RETURN;
  END IF;
  scope := commerce_access.dodo_scope();
  IF scope.login_name IS NULL THEN RETURN; END IF;

  -- The canonical lock order for the final-send command (§5.2), mirroring the
  -- evidence command: #1 shared, the buyer and founder #2 account rows in UUID
  -- order, their identity rows in primary-key order, the verifier-side
  -- login/deployment/candidate/keyset/binding locks, then the checkout, dispatch
  -- and request-record rows.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:configuration:' || scope.environment::text, 0));
  SELECT c.account_id, d.actor_identity_id, s.founder_account_id
    INTO final_buyer_account, final_actor_identity, final_founder_account
    FROM public.checkouts c
    JOIN public.checkout_dispatch_state d ON d.checkout_id = c.id
    JOIN public.settlement_route_versions r ON r.environment = scope.environment AND r.id = c.route_version_id
    JOIN public.seller_profiles s ON s.environment = r.environment AND s.id = r.seller_id
    WHERE c.id = local_id;
  IF final_buyer_account IS NULL OR final_actor_identity IS NULL THEN
    RETURN;
  END IF;
  IF final_founder_account IS NOT DISTINCT FROM final_buyer_account THEN final_founder_account := NULL; END IF;
  IF final_founder_account IS NOT NULL AND final_founder_account < final_buyer_account THEN
    PERFORM 1 FROM public.accounts a WHERE a.id = final_founder_account AND a.state = 'active' AND a.deleted_at IS NULL FOR SHARE;
  END IF;
  PERFORM 1 FROM public.accounts a
    WHERE a.id = final_buyer_account AND a.state = 'active' AND a.deleted_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF final_founder_account IS NOT NULL AND final_founder_account > final_buyer_account THEN
    PERFORM 1 FROM public.accounts a WHERE a.id = final_founder_account AND a.state = 'active' AND a.deleted_at IS NULL FOR SHARE;
  END IF;
  IF final_founder_account IS NOT NULL THEN
    SELECT i.id INTO final_founder_identity
      FROM public.auth_identities i
      INNER JOIN public.privileged_role_assignments a ON a.environment = scope.environment
        AND a.account_id = final_founder_account AND a.role_kind = 'founder' AND a.revoked_at IS NULL
      WHERE i.account_id = final_founder_account AND i.provider = 'clerk' AND i.revoked_at IS NULL
      ORDER BY i.id LIMIT 1;
  END IF;
  IF final_founder_identity IS NOT NULL AND final_founder_identity < final_actor_identity THEN
    PERFORM 1 FROM public.auth_identities i WHERE i.id = final_founder_identity AND i.revoked_at IS NULL FOR SHARE;
  END IF;
  PERFORM 1 FROM public.auth_identities i
    WHERE i.id = final_actor_identity AND i.revoked_at IS NULL
    FOR SHARE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF final_founder_identity IS NOT NULL AND final_founder_identity >= final_actor_identity THEN
    PERFORM 1 FROM public.auth_identities i WHERE i.id = final_founder_identity AND i.revoked_at IS NULL FOR SHARE;
  END IF;
  PERFORM 1 FROM commerce_access.provider_verifier_logins login
    WHERE login.login_name = scope.login_name AND login.enabled
    FOR SHARE;
  PERFORM 1 FROM public.config_bootstrap_approvals approval
    WHERE approval.environment = scope.environment AND approval.deployment_id = scope.deployment_id
      AND approval.revoked_at IS NULL
    FOR SHARE;
  PERFORM 1 FROM public.payment_merchant_accounts m
    WHERE m.environment = scope.environment AND m.provider = 'dodo'
      AND m.state IN ('active','drain_only')
      AND commerce_access.dodo_route_approved(scope.environment, scope.deployment_id, m.id, NULL)
    ORDER BY m.id
    FOR SHARE;
  PERFORM 1 FROM commerce_access.provider_webhook_keysets k
    WHERE k.environment = scope.environment
    ORDER BY k.merchant_account_id, k.generation
    FOR SHARE;
  PERFORM 1 FROM commerce_access.provider_merchant_bindings b
    WHERE b.environment = scope.environment
    ORDER BY b.merchant_account_id, b.generation
    FOR SHARE;

  SELECT c.id, c.state, c.request_id, c.merchant_account_id, c.route_version_id, c.catalog_price_id,
      c.catalog_id, c.quoted_amount_minor, c.quoted_currency, c.expires_at,
      d.dispatch_state, d.provider_checkout_ref, d.updated_at AS dispatch_updated_at,
      d.start_invocation_id, d.start_at, d.plan_digest, d.bound_deployment, d.start_publication_id,
      d.identity_policy_version, d.session_expires_at_ms, d.deadline_ms, d.send_by,
      e.scope_digest, e.deadline_ms AS evidence_deadline_ms, e.send_by AS evidence_send_by,
      e.publication_id AS evidence_publication_id, e.binding_generation AS evidence_binding_generation,
      e.invocation_id AS evidence_invocation_id, e.plan_digest AS evidence_plan_digest,
      e.provider_origin, e.provider_product_ref, e.ttl_minutes, e.return_url_base
    INTO request_row
    FROM public.checkouts c
    JOIN public.checkout_dispatch_state d ON d.checkout_id = c.id
    LEFT JOIN commerce_access.dodo_dispatch_requests e ON e.checkout_id = c.id
    WHERE c.id = local_id
    FOR UPDATE OF c, d;
  IF request_row.id IS NULL OR request_row.scope_digest IS NULL
    OR request_row.dispatch_state IS DISTINCT FROM 'dispatch_started_uncertain'
    OR request_row.provider_checkout_ref IS NOT NULL
    OR request_row.state IS DISTINCT FROM 'pending' THEN
    RETURN;
  END IF;

  -- The last fresh statement after waits: the single clock sample and the complete
  -- authoritative projection recomputed from scratch, compared with the immutable
  -- scope digest of the confirmed evidence submission (§5.2).
  sample := clock_timestamp();
  SELECT * INTO projection FROM commerce_access.dodo_checkout_scope(sample);
  now_ms := (floor(extract(epoch from sample) * 1000))::bigint;
  IF projection.publication_id IS NULL
    OR projection.scope_digest IS DISTINCT FROM request_row.scope_digest
    OR projection.publication_id IS DISTINCT FROM request_row.start_publication_id
    OR projection.publication_id IS DISTINCT FROM request_row.evidence_publication_id
    OR NOT (request_row.merchant_account_id = ANY (projection.candidate_keys))
    OR request_row.evidence_invocation_id IS DISTINCT FROM request_row.start_invocation_id
    OR request_row.evidence_plan_digest IS DISTINCT FROM request_row.plan_digest
    OR request_row.evidence_deadline_ms IS DISTINCT FROM request_row.deadline_ms
    OR request_row.evidence_send_by IS DISTINCT FROM request_row.send_by
    OR request_row.deadline_ms <= now_ms
    OR request_row.session_expires_at_ms IS NULL
    OR request_row.session_expires_at_ms < request_row.deadline_ms
    OR request_row.expires_at <= sample THEN
    RETURN;
  END IF;

  -- The SQL-validated target against the locked catalog, route and economic pins:
  -- the canonical catalog price, seller and route, merchant, provider product
  -- reference, quoted minor-unit amount and currency (§5.2 product-to-charge SQL
  -- half; the isolated verifier owns the separate affirmative charge proof).
  SELECT r.merchant_account_id, cp.provider_price_ref, cp.amount_minor, cp.currency,
      b.generation AS binding_generation
    INTO chain
    FROM public.catalog_prices cp
    INNER JOIN public.settlement_route_versions r ON r.environment = scope.environment AND r.id = cp.route_version_id
    INNER JOIN public.seller_profiles seller ON seller.environment = r.environment AND seller.id = r.seller_id
    INNER JOIN public.payment_merchant_accounts m ON m.environment = r.environment AND m.id = r.merchant_account_id
    LEFT JOIN LATERAL commerce_access.dodo_binding(scope.environment, scope.deployment_id, m.id) b
      ON b.evidence_class = scope.evidence_class
    WHERE cp.id = request_row.catalog_price_id AND cp.route_version_id = request_row.route_version_id
      AND cp.catalog_version_id = request_row.catalog_id
      AND cp.amount_minor = request_row.quoted_amount_minor AND cp.currency = request_row.quoted_currency
      AND m.state = 'active' AND seller.state = 'active'
    FOR SHARE OF m, seller;
  IF NOT FOUND
    OR chain.merchant_account_id IS DISTINCT FROM request_row.merchant_account_id
    OR chain.provider_price_ref IS DISTINCT FROM request_row.provider_product_ref
    OR chain.amount_minor IS DISTINCT FROM request_row.quoted_amount_minor
    OR chain.currency IS DISTINCT FROM request_row.quoted_currency
    OR chain.binding_generation IS DISTINCT FROM request_row.evidence_binding_generation THEN
    RETURN;
  END IF;

  RETURN QUERY SELECT 'checkout_send'::text, request_row.merchant_account_id, NULL::text, NULL::text,
    request_row.request_id, request_row.route_version_id, request_row.catalog_price_id,
    request_row.quoted_amount_minor, request_row.quoted_currency, request_row.provider_product_ref,
    to_char(request_row.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    to_char(request_row.dispatch_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    request_row.evidence_binding_generation, request_row.evidence_publication_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.read_dodo_invocation_target(text, uuid)
  FROM PUBLIC, resume_commerce_runtime;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.read_dodo_invocation_target(text, uuid) TO resume_provider_verifier;
--> statement-breakpoint
-- The approved Topic 6.6 §1.4.4a D8 amendment: the generic start branch is removed
-- from record_dispatch_transition. The function keeps the expiry resolution
-- (not_dispatched) and the confirmed-reference transition (dispatched); the only
-- transition into dispatch_started_uncertain is the dedicated commerce command
-- start_checkout_dispatch.
CREATE OR REPLACE FUNCTION commerce_access.record_dispatch_transition(
  bound_environment public.governance_environment, checkout_id uuid, target_state text, provider_checkout_ref text
) RETURNS TABLE (outcome text, dispatch_state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  owner_id uuid;
  merchant_id uuid;
  purchase public.checkouts;
  evidence public.checkout_dispatch_state;
  at_time timestamptz;
BEGIN
  IF NOT commerce_access.billing_local($1) OR $2 IS NULL
    OR ($3 IN ('not_dispatched', 'dispatched')) IS NOT TRUE
    OR ($3 = 'dispatched') IS DISTINCT FROM ($4 IS NOT NULL)
    OR ($4 IS NOT NULL AND octet_length($4) NOT BETWEEN 1 AND 256)
  THEN RETURN QUERY SELECT 'invalid_request'::text, NULL::text; RETURN; END IF;

  SELECT c.account_id, c.merchant_account_id INTO owner_id, merchant_id FROM public.checkouts c
  JOIN public.payment_merchant_accounts m ON m.id = c.merchant_account_id
  WHERE c.id = $2 AND m.environment = $1;
  IF NOT FOUND THEN RETURN QUERY SELECT 'access_denied'::text, NULL::text; RETURN; END IF;
  PERFORM 1 FROM public.accounts a WHERE a.id = owner_id FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'access_denied'::text, NULL::text; RETURN; END IF;
  SELECT c.* INTO STRICT purchase FROM public.checkouts c WHERE c.id = $2 FOR UPDATE;
  SELECT d.* INTO evidence FROM public.checkout_dispatch_state d WHERE d.checkout_id = $2 FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'checkout_unresolved'::text, NULL::text; RETURN; END IF;
  at_time := clock_timestamp();

  IF $3 = 'not_dispatched' THEN
    -- This request cannot reset an ambiguous dispatch. 7.8 has no verified
    -- non-creation evidence writer yet. An already-undispatched row can expire.
    IF evidence.dispatch_state <> 'not_dispatched' THEN
      RETURN QUERY SELECT 'provider_unavailable'::text, evidence.dispatch_state;
    ELSIF purchase.state = 'unfulfilled' THEN
      RETURN QUERY SELECT 'unfulfilled'::text, evidence.dispatch_state;
    ELSIF purchase.state <> 'pending' OR purchase.expires_at > at_time
      OR evidence.updated_at >= transaction_timestamp()
      OR purchase.provider_checkout_ref IS NOT NULL
      OR EXISTS (SELECT 1 FROM public.payments p WHERE p.checkout_id = $2) THEN
      RETURN QUERY SELECT 'checkout_unresolved'::text, evidence.dispatch_state;
    ELSE
      UPDATE public.checkouts c SET state = 'unfulfilled', updated_at = at_time WHERE c.id = $2;
      RETURN QUERY SELECT 'unfulfilled'::text, evidence.dispatch_state;
    END IF;
    RETURN;
  END IF;

  IF $3 = 'dispatched' AND evidence.dispatch_state = 'dispatched'
    AND evidence.provider_checkout_ref = $4 AND purchase.provider_checkout_ref = $4
  THEN RETURN QUERY SELECT 'duplicate'::text, evidence.dispatch_state; RETURN; END IF;

  IF purchase.state <> 'pending' OR purchase.provider_checkout_ref IS NOT NULL
    OR ($3 = 'dispatched' AND (evidence.dispatch_state <> 'dispatch_started_uncertain'
      OR evidence.updated_at >= transaction_timestamp()))
  THEN RETURN QUERY SELECT 'checkout_unresolved'::text, evidence.dispatch_state; RETURN; END IF;

  UPDATE public.checkout_dispatch_state d SET dispatch_state = $3, provider_checkout_ref = $4,
    updated_at = greatest(at_time, evidence.updated_at) WHERE d.checkout_id = $2;
  IF $3 = 'dispatched' THEN
    UPDATE public.checkouts c SET provider_checkout_ref = $4, updated_at = at_time WHERE c.id = $2;
  END IF;
  RETURN QUERY SELECT 'recorded'::text, $3;
END
$$;
--> statement-breakpoint
-- §2.7: the commerce-only expiry selector for the bounded sweep. Requires the
-- bound local deployment and access to the immutable checkout environment, and a
-- limit in 1-25. Read committed pending rows with passed quote expiry (inclusive
-- boundary), committed not_dispatched evidence from an earlier transaction, null
-- checkout/evidence reference and no payment. Returns only (checkout_id,
-- expires_at) ordered ascending by (expires_at, checkout_id) with the optional
-- keyset cursor as a pair. No buyer, provider or payment fields are projected.
CREATE FUNCTION commerce_access.read_expired_undispatched_checkouts(
  bound_environment public.governance_environment,
  bound_deployment text,
  after_expires_at timestamptz,
  after_checkout_id uuid,
  row_limit integer
) RETURNS TABLE (checkout_id uuid, expires_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development')
    OR bound_deployment IS NULL OR btrim(bound_deployment) = ''
    OR row_limit IS NULL OR row_limit NOT BETWEEN 1 AND 25
    OR (after_expires_at IS NULL) IS DISTINCT FROM (after_checkout_id IS NULL)
    OR NOT commerce_access.is_authorized_deployment(bound_environment, bound_deployment) THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT c.id, c.expires_at
  FROM public.checkouts c
  JOIN public.checkout_dispatch_state d ON d.checkout_id = c.id
  JOIN public.catalog_prices cp ON cp.id = c.catalog_price_id
  JOIN public.catalog_versions cv ON cv.id = cp.catalog_version_id
  WHERE c.state = 'pending'
    AND c.expires_at <= clock_timestamp()
    AND c.provider_checkout_ref IS NULL
    AND d.dispatch_state = 'not_dispatched'
    AND d.provider_checkout_ref IS NULL
    AND d.updated_at < transaction_timestamp()
    AND NOT EXISTS (SELECT 1 FROM public.payments p WHERE p.checkout_id = c.id)
    AND cv.environment = bound_environment
    AND (after_expires_at IS NULL OR (c.expires_at, c.id) > (after_expires_at, after_checkout_id))
  ORDER BY c.expires_at, c.id
  LIMIT row_limit;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.read_expired_undispatched_checkouts(public.governance_environment, text, timestamptz, uuid, integer)
  FROM PUBLIC, resume_provider_verifier;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.read_expired_undispatched_checkouts(public.governance_environment, text, timestamptz, uuid, integer)
  TO resume_commerce_runtime;
--> statement-breakpoint
-- §5.1 effective privileges: the verifier's sole-role allowlist gains the dispatch
-- request writer; no runtime role holds any other new grant, PUBLIC holds none,
-- and no grant options exist. The readiness probe asserts the exact matrix on both
-- real logins.
REVOKE ALL ON FUNCTION commerce_access.dodo_checkout_scope(timestamptz) FROM resume_provider_verifier, resume_commerce_runtime;
--> statement-breakpoint
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['resume_governance_bootstrap', 'resume_governance_runtime',
    'resume_identity_runtime', 'resume_privacy_runtime', 'resume_eligibility_runtime',
    'resume_policy_runtime', 'resume_commerce_runtime', 'resume_provider_verifier']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION commerce_access.valid_checkout_policy(jsonb) FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON FUNCTION commerce_access.checkout_expiry_sweep_valid(jsonb) FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON FUNCTION commerce_access.active_identity_policy_version(public.governance_environment) FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON FUNCTION commerce_access.dodo_checkout_scope(timestamptz) FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
