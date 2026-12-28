CREATE TABLE "billing_event_conflicts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"original_event_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"provider_transaction_ref" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"payload_digest" "bytea" NOT NULL,
	"event_fields" jsonb NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	CONSTRAINT "billing_event_conflicts_variant" UNIQUE NULLS NOT DISTINCT("original_event_id","event_type","provider_transaction_ref","occurred_at","payload_digest","event_fields"),
	CONSTRAINT "billing_event_conflicts_shape" CHECK ("billing_event_conflicts"."event_type" in ('payment.captured', 'payment.refunded', 'dispute.opened', 'dispute.won', 'dispute.lost')
    and ("billing_event_conflicts"."provider_transaction_ref" is null or octet_length("billing_event_conflicts"."provider_transaction_ref") between 1 and 256)
    and isfinite("billing_event_conflicts"."occurred_at") and isfinite("billing_event_conflicts"."received_at") and octet_length("billing_event_conflicts"."payload_digest") = 32
    and jsonb_typeof("billing_event_conflicts"."event_fields") = 'object' and octet_length("billing_event_conflicts"."event_fields"::text) <= 1024)
);
--> statement-breakpoint
CREATE TABLE "billing_event_facts" (
	"webhook_event_id" uuid PRIMARY KEY NOT NULL,
	"event_fields" jsonb NOT NULL,
	CONSTRAINT "billing_event_facts_shape" CHECK (jsonb_typeof("billing_event_facts"."event_fields") = 'object'
    and octet_length("billing_event_facts"."event_fields"::text) <= 1024)
);
--> statement-breakpoint
CREATE TABLE "billing_outbox_events" (
	"webhook_event_id" uuid PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"attempts" integer NOT NULL,
	"available_at" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone,
	"claim_txid" bigint,
	"created_at" timestamp with time zone NOT NULL,
	"delivered_at" timestamp with time zone,
	"failure_code" text,
	CONSTRAINT "billing_outbox_attempt_bounds" CHECK ("billing_outbox_events"."attempts" between 0 and 10),
	CONSTRAINT "billing_outbox_failure_code" CHECK ("billing_outbox_events"."failure_code" is null or "billing_outbox_events"."failure_code" = 'delivery_failed'),
	CONSTRAINT "billing_outbox_state_shape" CHECK (
    ("billing_outbox_events"."state" = 'leased' and "billing_outbox_events"."lease_until" is not null and "billing_outbox_events"."claim_txid" is not null and "billing_outbox_events"."delivered_at" is null and "billing_outbox_events"."failure_code" is null)
    or ("billing_outbox_events"."state" = 'delivered' and "billing_outbox_events"."lease_until" is null and "billing_outbox_events"."claim_txid" is null and "billing_outbox_events"."delivered_at" is not null and "billing_outbox_events"."failure_code" is null)
    or ("billing_outbox_events"."state" = 'pending' and "billing_outbox_events"."lease_until" is null and "billing_outbox_events"."claim_txid" is null and "billing_outbox_events"."delivered_at" is null)
    or ("billing_outbox_events"."state" = 'dead' and "billing_outbox_events"."lease_until" is null and "billing_outbox_events"."claim_txid" is null and "billing_outbox_events"."delivered_at" is null and "billing_outbox_events"."failure_code" is not null))
);
--> statement-breakpoint
CREATE TABLE "checkout_dispatch_state" (
	"checkout_id" uuid PRIMARY KEY NOT NULL,
	"dispatch_state" text NOT NULL,
	"provider_checkout_ref" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "checkout_dispatch_state_shape" CHECK ("checkout_dispatch_state"."dispatch_state" in ('not_dispatched', 'dispatch_started_uncertain', 'dispatched')
    and ("checkout_dispatch_state"."dispatch_state" = 'dispatched') = ("checkout_dispatch_state"."provider_checkout_ref" is not null)
    and ("checkout_dispatch_state"."provider_checkout_ref" is null or octet_length("checkout_dispatch_state"."provider_checkout_ref") between 1 and 256)
    and isfinite("checkout_dispatch_state"."recorded_at") and isfinite("checkout_dispatch_state"."updated_at") and "checkout_dispatch_state"."updated_at" >= "checkout_dispatch_state"."recorded_at")
);
--> statement-breakpoint
CREATE TABLE "webhook_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_account_id" uuid NOT NULL,
	"provider_event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"provider_transaction_ref" text,
	"payment_id" uuid,
	"occurred_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"processing_state" text NOT NULL,
	"attempts" integer NOT NULL,
	"last_error_code" text,
	"processed_at" timestamp with time zone,
	"payload_digest" "bytea" NOT NULL,
	CONSTRAINT "webhook_events_merchant_event" UNIQUE("merchant_account_id","provider_event_id"),
	CONSTRAINT "webhook_events_type" CHECK ("webhook_events"."event_type" in ('payment.captured', 'payment.refunded', 'dispute.opened', 'dispute.won', 'dispute.lost')),
	CONSTRAINT "webhook_events_identity" CHECK (octet_length("webhook_events"."provider_event_id") between 1 and 256
    and ("webhook_events"."provider_transaction_ref" is null or octet_length("webhook_events"."provider_transaction_ref") between 1 and 256)
    and isfinite("webhook_events"."occurred_at") and isfinite("webhook_events"."received_at") and octet_length("webhook_events"."payload_digest") = 32),
	CONSTRAINT "webhook_events_processing" CHECK ("webhook_events"."processing_state" in ('received', 'processed', 'ignored', 'quarantined')
    and "webhook_events"."attempts" between 0 and 10
    and ("webhook_events"."processing_state" = 'processed') = ("webhook_events"."payment_id" is not null)
    and ("webhook_events"."processing_state" = 'processed') = ("webhook_events"."processed_at" is not null)
    and ("webhook_events"."processed_at" is null or isfinite("webhook_events"."processed_at"))
    and ("webhook_events"."processing_state" <> 'quarantined' or "webhook_events"."last_error_code" is not null)
    and ("webhook_events"."processing_state" not in ('processed', 'ignored') or "webhook_events"."last_error_code" is null)
    and ("webhook_events"."last_error_code" is null or "webhook_events"."last_error_code" in ('unsupported_tax', 'financial_conflict', 'binding_conflict', 'legacy_payment', 'checkout_unresolved', 'authority_unavailable')))
);
--> statement-breakpoint
ALTER TABLE "billing_event_conflicts" ADD CONSTRAINT "billing_event_conflicts_original_event_id_webhook_events_id_fk" FOREIGN KEY ("original_event_id") REFERENCES "public"."webhook_events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_event_facts" ADD CONSTRAINT "billing_event_facts_webhook_event_id_webhook_events_id_fk" FOREIGN KEY ("webhook_event_id") REFERENCES "public"."webhook_events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_outbox_events" ADD CONSTRAINT "billing_outbox_events_webhook_event_id_webhook_events_id_fk" FOREIGN KEY ("webhook_event_id") REFERENCES "public"."webhook_events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkout_dispatch_state" ADD CONSTRAINT "checkout_dispatch_state_checkout_id_checkouts_id_fk" FOREIGN KEY ("checkout_id") REFERENCES "public"."checkouts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_merchant_account_id_payment_merchant_accounts_id_fk" FOREIGN KEY ("merchant_account_id") REFERENCES "public"."payment_merchant_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE TABLE public.billing_payment_creations (
  payment_id uuid PRIMARY KEY,
  created_txid bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE public.billing_payment_creations
  ADD CONSTRAINT billing_payment_creations_payment_id_payments_id_fk
  FOREIGN KEY (payment_id) REFERENCES public.payments(id) ON DELETE RESTRICT;
--> statement-breakpoint
CREATE TABLE public.billing_settlement_provenance (
  payment_id uuid PRIMARY KEY,
  webhook_event_id uuid NOT NULL,
  application_txid bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE public.billing_settlement_provenance
  ADD CONSTRAINT billing_settlement_provenance_payment_id_payments_id_fk
  FOREIGN KEY (payment_id) REFERENCES public.payments(id) ON DELETE RESTRICT,
  ADD CONSTRAINT billing_settlement_provenance_webhook_event_id_webhook_events_id_fk
  FOREIGN KEY (webhook_event_id) REFERENCES public.webhook_events(id) ON DELETE RESTRICT,
  ADD CONSTRAINT billing_settlement_provenance_webhook_event_id_key UNIQUE (webhook_event_id);
--> statement-breakpoint
CREATE TABLE public.billing_event_application_commits (
  webhook_event_id uuid NOT NULL,
  attempts integer NOT NULL,
  processing_state text NOT NULL,
  committed_txid bigint NOT NULL,
  PRIMARY KEY (webhook_event_id, attempts),
  CONSTRAINT billing_event_application_commits_terminal CHECK (processing_state IN ('processed', 'ignored', 'quarantined'))
);
--> statement-breakpoint
ALTER TABLE public.billing_event_application_commits
  ADD CONSTRAINT billing_event_application_commits_webhook_event_id_webhook_events_id_fk
  FOREIGN KEY (webhook_event_id) REFERENCES public.webhook_events(id) ON DELETE RESTRICT;
--> statement-breakpoint
CREATE TABLE public.billing_outbox_delivery_commits (
  webhook_event_id uuid PRIMARY KEY,
  attempts integer NOT NULL,
  committed_txid bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE public.billing_outbox_delivery_commits
  ADD CONSTRAINT billing_outbox_delivery_commits_webhook_event_id_webhook_events_id_fk
  FOREIGN KEY (webhook_event_id) REFERENCES public.webhook_events(id) ON DELETE RESTRICT;
--> statement-breakpoint
REVOKE ALL ON public.billing_payment_creations, public.billing_settlement_provenance,
  public.billing_event_application_commits, public.billing_outbox_delivery_commits
  FROM PUBLIC, resume_commerce_runtime, resume_governance_runtime, resume_governance_publish,
  resume_governance_authority, resume_governance_bootstrap, resume_identity_runtime,
  resume_privacy_runtime, resume_eligibility_runtime, resume_policy_runtime;
--> statement-breakpoint
CREATE INDEX "billing_event_conflicts_received_idx" ON "billing_event_conflicts" USING btree ("received_at","id");--> statement-breakpoint
CREATE INDEX "billing_outbox_available_idx" ON "billing_outbox_events" USING btree ("state","available_at","created_at","webhook_event_id");--> statement-breakpoint
CREATE INDEX "billing_outbox_leases_idx" ON "billing_outbox_events" USING btree ("state","lease_until");--> statement-breakpoint
CREATE INDEX "webhook_events_processing_idx" ON "webhook_events" USING btree ("processing_state","received_at");--> statement-breakpoint
CREATE INDEX "webhook_events_transaction_idx" ON "webhook_events" USING btree ("merchant_account_id","provider_transaction_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_events_original_capture" ON "webhook_events" USING btree ("payment_id") WHERE "webhook_events"."event_type" = 'payment.captured' and "webhook_events"."processing_state" = 'processed';--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_status_state" CHECK ("payments"."status" in ('settled', 'requires_resolution', 'disputed', 'refunded')) NOT VALID;
--> statement-breakpoint
-- Runtime roles enter only through the definer functions below.
REVOKE ALL ON public.webhook_events, public.billing_event_facts, public.billing_event_conflicts,
  public.billing_outbox_events, public.checkout_dispatch_state FROM PUBLIC, resume_commerce_runtime,
  resume_governance_runtime, resume_governance_publish, resume_governance_authority, resume_governance_bootstrap,
  resume_identity_runtime, resume_privacy_runtime, resume_eligibility_runtime, resume_policy_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_local(environment public.governance_environment)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(environment IN ('test', 'development'), false)
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_fields(kind text, fields jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  expected text[];
  amounts text[];
  key text;
  amount numeric;
  seen_at timestamptz;
BEGIN
  IF jsonb_typeof(fields) IS DISTINCT FROM 'object' OR octet_length(fields::text) > 1024 THEN RETURN NULL; END IF;
  CASE kind
    WHEN 'payment.captured' THEN
      expected := array['provider_checkout_ref','subtotal_minor','tax_minor','total_minor','currency','provider_updated_at','tax_treatment'];
      amounts := array['subtotal_minor','tax_minor','total_minor'];
      IF (fields->>'tax_treatment' IN ('zero_tax','inclusive','additive','unqualified')) IS NOT TRUE
        OR (fields->'provider_checkout_ref' IS DISTINCT FROM 'null'::jsonb
          AND (jsonb_typeof(fields->'provider_checkout_ref') = 'string'
            AND octet_length(fields->>'provider_checkout_ref') BETWEEN 1 AND 256) IS NOT TRUE) THEN RETURN NULL; END IF;
    WHEN 'payment.refunded' THEN
      expected := array['refund_amount_minor','currency','case_ref','provider_updated_at'];
      amounts := array['refund_amount_minor'];
    WHEN 'dispute.opened', 'dispute.won', 'dispute.lost' THEN
      expected := array['case_ref','provider_updated_at'];
      amounts := array[]::text[];
    ELSE RETURN NULL;
  END CASE;
  IF NOT (fields ?& expected) OR EXISTS (SELECT 1 FROM jsonb_object_keys(fields) AS k(name) WHERE NOT (k.name = ANY(expected)))
    OR (fields ? 'currency' AND (jsonb_typeof(fields->'currency') = 'string' AND fields->>'currency' ~ '^[A-Z]{3}$') IS NOT TRUE)
    OR (fields ? 'case_ref' AND (jsonb_typeof(fields->'case_ref') = 'string'
      AND octet_length(fields->>'case_ref') BETWEEN 1 AND 256) IS NOT TRUE)
    OR (jsonb_typeof(fields->'provider_updated_at') = 'string'
      AND fields->>'provider_updated_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?Z$') IS NOT TRUE
  THEN RETURN NULL; END IF;
  seen_at := (fields->>'provider_updated_at')::timestamptz;
  IF NOT isfinite(seen_at) THEN RETURN NULL; END IF;
  FOREACH key IN ARRAY amounts LOOP
    IF jsonb_typeof(fields->key) IS DISTINCT FROM 'number' THEN RETURN NULL; END IF;
    amount := (fields->>key)::numeric;
    IF amount < 0 OR amount > 9223372036854775807 OR amount <> trunc(amount) THEN RETURN NULL; END IF;
    fields := jsonb_set(fields, array[key], to_jsonb(amount::bigint));
  END LOOP;
  fields := jsonb_set(fields, '{provider_updated_at}', to_jsonb(to_char(seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')));
  IF octet_length(fields::text) > 1024 THEN RETURN NULL; END IF;
  RETURN fields;
EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_reject_mutation()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Billing evidence is retained' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
CREATE TRIGGER billing_facts_immutable BEFORE UPDATE OR DELETE ON public.billing_event_facts
  FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER billing_facts_no_truncate BEFORE TRUNCATE ON public.billing_event_facts
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER billing_conflicts_immutable BEFORE UPDATE OR DELETE ON public.billing_event_conflicts
  FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER billing_conflicts_no_truncate BEFORE TRUNCATE ON public.billing_event_conflicts
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER billing_outbox_no_delete BEFORE DELETE ON public.billing_outbox_events
  FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER billing_outbox_no_truncate BEFORE TRUNCATE ON public.billing_outbox_events
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER billing_receipts_no_delete BEFORE DELETE ON public.webhook_events
  FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER billing_receipts_no_truncate BEFORE TRUNCATE ON public.webhook_events
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_guard_receipt()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.processing_state <> 'received' OR NEW.attempts <> 0 OR NEW.last_error_code IS NOT NULL THEN
      RAISE EXCEPTION 'New billing receipts must start unprocessed' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF (
    (OLD.id, OLD.merchant_account_id, OLD.provider_event_id, OLD.event_type, OLD.provider_transaction_ref,
       OLD.occurred_at, OLD.received_at, OLD.payload_digest) IS DISTINCT FROM
    (NEW.id, NEW.merchant_account_id, NEW.provider_event_id, NEW.event_type, NEW.provider_transaction_ref,
       NEW.occurred_at, NEW.received_at, NEW.payload_digest)
    OR OLD.processing_state <> 'received' OR NEW.attempts <= OLD.attempts
  ) THEN
    RAISE EXCEPTION 'Billing receipt identity and terminal evidence are immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.event_type = 'payment.captured' AND NEW.processing_state = 'processed'
    AND NOT EXISTS (
      SELECT 1 FROM public.billing_settlement_provenance provenance
      WHERE provenance.payment_id = NEW.payment_id AND provenance.webhook_event_id = NEW.id
        AND provenance.application_txid = txid_current()
    )
  THEN
    RAISE EXCEPTION 'Capture receipt lacks same-transaction payment provenance' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER billing_receipts_guard BEFORE INSERT OR UPDATE ON public.webhook_events
  FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_guard_receipt();
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_guard_queue()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.webhook_event_id IS DISTINCT FROM NEW.webhook_event_id OR OLD.created_at IS DISTINCT FROM NEW.created_at
    OR OLD.state IN ('delivered', 'dead')
    OR (NEW.state = 'leased' AND (
      NEW.attempts <> OLD.attempts + 1 OR NEW.claim_txid IS NULL
      OR (OLD.state = 'leased' AND OLD.lease_until > clock_timestamp())))
    OR (NEW.state <> 'leased' AND NEW.attempts <> OLD.attempts)
    OR (NEW.state <> 'leased' AND NEW.claim_txid IS NOT NULL)
    OR (NEW.state = 'leased' AND NEW.claim_txid IS NULL)
    OR (OLD.state = 'pending' AND NEW.state NOT IN ('leased', 'dead'))
  THEN RAISE EXCEPTION 'Invalid billing delivery transition' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER billing_outbox_guard BEFORE UPDATE ON public.billing_outbox_events
  FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_guard_queue();
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_record_payment_creation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.billing_payment_creations (payment_id, created_txid)
    VALUES (NEW.id, txid_current());
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER billing_payment_creation AFTER INSERT ON public.payments
  FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_record_payment_creation();
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_record_application_commit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.billing_event_application_commits
    (webhook_event_id, attempts, processing_state, committed_txid)
  VALUES (NEW.id, NEW.attempts, NEW.processing_state, txid_current());
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER billing_receipt_application_commit
  AFTER UPDATE ON public.webhook_events DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.processing_state = 'received' AND NEW.processing_state <> 'received')
  EXECUTE FUNCTION commerce_access.billing_record_application_commit();
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_record_delivery_commit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.billing_outbox_delivery_commits (webhook_event_id, attempts, committed_txid)
  VALUES (NEW.webhook_event_id, NEW.attempts, txid_current());
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER billing_outbox_delivery_commit
  AFTER UPDATE ON public.billing_outbox_events DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.state <> 'delivered' AND NEW.state = 'delivered')
  EXECUTE FUNCTION commerce_access.billing_record_delivery_commit();
--> statement-breakpoint
DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'billing_payment_creations', 'billing_settlement_provenance',
    'billing_event_application_commits', 'billing_outbox_delivery_commits'
  ] LOOP
    EXECUTE format('CREATE TRIGGER %I_no_update_delete BEFORE UPDATE OR DELETE ON public.%I
      FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_reject_mutation()', table_name, table_name);
    EXECUTE format('CREATE TRIGGER %I_no_truncate BEFORE TRUNCATE ON public.%I
      FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.billing_reject_mutation()', table_name, table_name);
  END LOOP;
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.record_verified_event(
  bound_environment public.governance_environment, merchant_account_id uuid, provider_event_id text,
  event_type text, provider_transaction_ref text, occurred_at timestamptz, payload_digest bytea, event_fields jsonb
) RETURNS TABLE (outcome text, event_id uuid, conflict_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  incoming jsonb;
  original record;
  receipt uuid;
  variant uuid;
  received timestamptz;
BEGIN
  IF NOT commerce_access.billing_local(bound_environment) OR merchant_account_id IS NULL
    OR (octet_length(provider_event_id) BETWEEN 1 AND 256) IS NOT TRUE
    OR (provider_transaction_ref IS NOT NULL AND octet_length(provider_transaction_ref) NOT BETWEEN 1 AND 256)
    OR isfinite(occurred_at) IS NOT TRUE OR octet_length(payload_digest) IS DISTINCT FROM 32
  THEN RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid; RETURN; END IF;

  incoming := commerce_access.billing_fields(event_type, event_fields);
  IF incoming IS NULL THEN RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid; RETURN; END IF;
  PERFORM 1 FROM public.payment_merchant_accounts m
    WHERE m.id = record_verified_event.merchant_account_id AND m.environment = bound_environment
      AND m.state IN ('active', 'drain_only') FOR SHARE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid; RETURN; END IF;

  received := clock_timestamp();
  INSERT INTO public.webhook_events AS event
    (merchant_account_id, provider_event_id, event_type, provider_transaction_ref, occurred_at, received_at,
     processing_state, attempts, payload_digest)
  VALUES ($2, $3, $4, $5, $6, received, 'received', 0, $7)
  ON CONFLICT ON CONSTRAINT webhook_events_merchant_event DO NOTHING
  RETURNING event.id INTO receipt;
  IF FOUND THEN
    INSERT INTO public.billing_event_facts VALUES (receipt, incoming);
    INSERT INTO public.billing_outbox_events (webhook_event_id, state, attempts, available_at, created_at)
      VALUES (receipt, 'pending', 0, received, received);
    RETURN QUERY SELECT 'recorded'::text, receipt, NULL::uuid;
    RETURN;
  END IF;

  -- A concurrent insert may have committed while ON CONFLICT waited. In read committed
  -- this separate statement sees that winner and locks it without altering its evidence.
  SELECT event.*, facts.event_fields INTO STRICT original
  FROM public.webhook_events event JOIN public.billing_event_facts facts ON facts.webhook_event_id = event.id
  WHERE event.merchant_account_id = $2 AND event.provider_event_id = $3 FOR UPDATE OF event;
  IF (original.event_type, original.provider_transaction_ref, original.occurred_at, original.payload_digest, original.event_fields)
    IS NOT DISTINCT FROM ($4, $5, $6, $7, incoming)
  THEN RETURN QUERY SELECT 'duplicate'::text, original.id, NULL::uuid; RETURN; END IF;

  INSERT INTO public.billing_event_conflicts AS evidence
    (original_event_id, event_type, provider_transaction_ref, occurred_at, payload_digest, event_fields, received_at)
  VALUES (original.id, $4, $5, $6, $7, incoming, clock_timestamp())
  ON CONFLICT ON CONSTRAINT billing_event_conflicts_variant DO NOTHING RETURNING evidence.id INTO variant;
  IF NOT FOUND THEN
    SELECT evidence.id INTO STRICT variant FROM public.billing_event_conflicts evidence
    WHERE evidence.original_event_id = original.id AND evidence.event_type = $4
      AND evidence.provider_transaction_ref IS NOT DISTINCT FROM $5 AND evidence.occurred_at = $6
      AND evidence.payload_digest = $7 AND evidence.event_fields = incoming;
  END IF;
  RETURN QUERY SELECT 'conflict'::text, NULL::uuid, variant;
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.claim_billing_outbox(bound_environment public.governance_environment, batch_limit integer)
RETURNS TABLE (webhook_event_id uuid, attempt integer, lease_until timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT commerce_access.billing_local(bound_environment) OR (batch_limit BETWEEN 1 AND 100) IS NOT TRUE THEN RETURN; END IF;

  WITH expired AS (
    SELECT queue.webhook_event_id FROM public.billing_outbox_events queue
    JOIN public.webhook_events event ON event.id = queue.webhook_event_id
    JOIN public.payment_merchant_accounts merchant ON merchant.id = event.merchant_account_id
    WHERE merchant.environment = bound_environment AND queue.attempts = 10
      AND NOT (event.event_type = 'dispute.won' AND event.processing_state = 'received'
        AND event.last_error_code IS NOT DISTINCT FROM 'authority_unavailable')
      AND (queue.state = 'pending' OR (queue.state = 'leased' AND queue.lease_until <= clock_timestamp()))
    ORDER BY queue.available_at, queue.created_at, queue.webhook_event_id
    LIMIT batch_limit FOR UPDATE OF queue SKIP LOCKED
  )
  UPDATE public.billing_outbox_events queue SET state = 'dead', lease_until = NULL, failure_code = 'delivery_failed'
    , claim_txid = NULL
  FROM expired WHERE queue.webhook_event_id = expired.webhook_event_id;

  RETURN QUERY WITH due AS (
    SELECT queue.webhook_event_id FROM public.billing_outbox_events queue
    JOIN public.webhook_events event ON event.id = queue.webhook_event_id
    JOIN public.payment_merchant_accounts merchant ON merchant.id = event.merchant_account_id
    WHERE merchant.environment = bound_environment AND queue.attempts < 10
      AND NOT (event.event_type = 'dispute.won' AND event.processing_state = 'received'
        AND event.last_error_code IS NOT DISTINCT FROM 'authority_unavailable')
      AND ((queue.state = 'pending' AND queue.available_at <= clock_timestamp())
        OR (queue.state = 'leased' AND queue.lease_until <= clock_timestamp()))
    ORDER BY queue.available_at, queue.created_at, queue.webhook_event_id
    LIMIT batch_limit FOR UPDATE OF queue SKIP LOCKED
  ), claimed AS (
    UPDATE public.billing_outbox_events queue SET state = 'leased', attempts = queue.attempts + 1,
      lease_until = clock_timestamp() + interval '30 seconds', failure_code = NULL,
      claim_txid = txid_current()
    FROM due WHERE queue.webhook_event_id = due.webhook_event_id
    RETURNING queue.*
  )
  SELECT claimed.webhook_event_id, claimed.attempts, claimed.lease_until
    FROM claimed ORDER BY claimed.available_at, claimed.created_at, claimed.webhook_event_id;
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_lock_queue(
  environment public.governance_environment, event_id uuid
) RETURNS public.billing_outbox_events LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  SELECT queue.* FROM public.billing_outbox_events queue
  JOIN public.webhook_events event ON event.id = queue.webhook_event_id
  JOIN public.payment_merchant_accounts merchant ON merchant.id = event.merchant_account_id
  WHERE queue.webhook_event_id = $2 AND merchant.environment = $1 AND commerce_access.billing_local($1)
  FOR UPDATE OF queue
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_live_lease(queue public.billing_outbox_events, expected_attempt integer)
RETURNS boolean LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  SELECT ($1.state = 'leased' AND $1.attempts = $2 AND $1.lease_until > clock_timestamp()
    AND $1.claim_txid IS NOT NULL AND $1.claim_txid <> txid_current()
    AND $1.lease_until - interval '30 seconds' < transaction_timestamp()) IS TRUE
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.read_claimed_billing_event(
  environment public.governance_environment, receipt_id uuid, attempt integer
) RETURNS TABLE (
  outcome text,
  terminal_disposition text,
  merchant_account_id uuid,
  provider_event_id text,
  event_type text,
  refund_amount_minor bigint,
  refund_currency char(3),
  case_ref text,
  provider_updated_at_utc text
) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  queue public.billing_outbox_events;
  receipt public.webhook_events;
  facts jsonb;
  normalized jsonb;
  witness public.billing_event_application_commits;
BEGIN
  IF $1 IS NULL OR $2 IS NULL OR $3 IS NULL
    OR NOT commerce_access.billing_local($1)
    OR $3 NOT BETWEEN 1 AND 10
    OR current_setting('transaction_isolation') IS DISTINCT FROM 'read committed'
  THEN
    RETURN QUERY SELECT 'invalid_request'::text, NULL::text, NULL::uuid, NULL::text, NULL::text,
      NULL::bigint, NULL::char(3), NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT queue_row.* INTO queue
  FROM public.billing_outbox_events queue_row
  JOIN public.webhook_events event ON event.id = queue_row.webhook_event_id
  JOIN public.payment_merchant_accounts merchant ON merchant.id = event.merchant_account_id
  WHERE queue_row.webhook_event_id = $2 AND merchant.environment = $1
    AND commerce_access.billing_local($1);
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::uuid, NULL::text, NULL::text,
      NULL::bigint, NULL::char(3), NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT event.* INTO STRICT receipt FROM public.webhook_events event
  WHERE event.id = $2 AND EXISTS (
    SELECT 1 FROM public.payment_merchant_accounts merchant
    WHERE merchant.id = event.merchant_account_id AND merchant.environment = $1
  );
  SELECT facts_row.event_fields INTO facts FROM public.billing_event_facts facts_row
  WHERE facts_row.webhook_event_id = receipt.id;

  IF queue.state IS DISTINCT FROM 'leased'
    OR queue.attempts IS DISTINCT FROM $3
    OR queue.claim_txid IS NULL
    OR queue.claim_txid = txid_current()
    OR queue.lease_until IS NULL
    OR queue.lease_until <= clock_timestamp()
  THEN
    RETURN QUERY SELECT 'lost'::text, NULL::text, NULL::uuid, NULL::text, NULL::text,
      NULL::bigint, NULL::char(3), NULL::text, NULL::text;
    RETURN;
  END IF;

  IF receipt.processing_state IN ('processed', 'ignored', 'quarantined') THEN
    IF receipt.attempts BETWEEN 1 AND $3 THEN
      SELECT witness_row.* INTO witness FROM public.billing_event_application_commits witness_row
      WHERE witness_row.webhook_event_id = receipt.id
        AND witness_row.attempts = receipt.attempts
        AND witness_row.processing_state = receipt.processing_state
        AND witness_row.committed_txid <> txid_current();
      IF FOUND THEN
        RETURN QUERY SELECT 'terminal'::text, receipt.processing_state, NULL::uuid, NULL::text, NULL::text,
          NULL::bigint, NULL::char(3), NULL::text, NULL::text;
      ELSE
        RETURN QUERY SELECT 'not_ready'::text, NULL::text, NULL::uuid, NULL::text, NULL::text,
          NULL::bigint, NULL::char(3), NULL::text, NULL::text;
      END IF;
    ELSE
      RETURN QUERY SELECT 'not_ready'::text, NULL::text, NULL::uuid, NULL::text, NULL::text,
        NULL::bigint, NULL::char(3), NULL::text, NULL::text;
    END IF;
    RETURN;
  END IF;

  IF receipt.processing_state IS DISTINCT FROM 'received'
    OR (receipt.event_type = 'dispute.won' AND receipt.processing_state = 'received'
      AND receipt.last_error_code = 'authority_unavailable')
  THEN
    RETURN QUERY SELECT 'lost'::text, NULL::text, NULL::uuid, NULL::text, NULL::text,
      NULL::bigint, NULL::char(3), NULL::text, NULL::text;
    RETURN;
  END IF;

  IF receipt.attempts > $3 THEN
    RETURN QUERY SELECT 'authority_unavailable'::text, NULL::text, NULL::uuid, NULL::text, NULL::text,
      NULL::bigint, NULL::char(3), NULL::text, NULL::text;
    RETURN;
  END IF;
  IF receipt.attempts = $3 THEN
    RETURN QUERY SELECT 'retry_required'::text, NULL::text, NULL::uuid, NULL::text, NULL::text,
      NULL::bigint, NULL::char(3), NULL::text, NULL::text;
    RETURN;
  END IF;

  normalized := commerce_access.billing_fields(receipt.event_type, facts);
  IF normalized IS NULL THEN
    RETURN QUERY SELECT 'authority_unavailable'::text, NULL::text, NULL::uuid, NULL::text, NULL::text,
      NULL::bigint, NULL::char(3), NULL::text, NULL::text;
    RETURN;
  END IF;

  IF receipt.event_type = 'payment.captured' THEN
    RETURN QUERY SELECT 'ready'::text, NULL::text, receipt.merchant_account_id,
      receipt.provider_event_id, receipt.event_type, NULL::bigint, NULL::char(3), NULL::text, NULL::text;
  ELSIF receipt.event_type = 'payment.refunded' THEN
    RETURN QUERY SELECT 'ready'::text, NULL::text, receipt.merchant_account_id,
      receipt.provider_event_id, receipt.event_type,
      (normalized->>'refund_amount_minor')::bigint,
      (normalized->>'currency')::char(3),
      normalized->>'case_ref',
      normalized->>'provider_updated_at';
  ELSIF receipt.event_type IN ('dispute.opened', 'dispute.won', 'dispute.lost') THEN
    RETURN QUERY SELECT 'ready'::text, NULL::text, receipt.merchant_account_id,
      receipt.provider_event_id, receipt.event_type,
      NULL::bigint, NULL::char(3),
      normalized->>'case_ref',
      normalized->>'provider_updated_at';
  ELSE
    RETURN QUERY SELECT 'authority_unavailable'::text, NULL::text, NULL::uuid, NULL::text, NULL::text,
      NULL::bigint, NULL::char(3), NULL::text, NULL::text;
  END IF;
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.complete_billing_outbox(
  bound_environment public.governance_environment, webhook_event_id uuid, attempt integer
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  queue public.billing_outbox_events;
BEGIN
  queue := commerce_access.billing_lock_queue($1, $2);
  IF NOT commerce_access.billing_live_lease(queue, $3) THEN RETURN 'lost'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.webhook_events event
    JOIN public.billing_event_application_commits committed
      ON committed.webhook_event_id = event.id AND committed.attempts = event.attempts
      AND committed.processing_state = event.processing_state
    WHERE event.id = $2 AND event.processing_state IN ('processed', 'ignored', 'quarantined')
      AND committed.committed_txid <> txid_current()
  ) THEN RETURN 'not_ready'; END IF;
  UPDATE public.billing_outbox_events q SET state = 'delivered', delivered_at = clock_timestamp(),
    lease_until = NULL, claim_txid = NULL, failure_code = NULL WHERE q.webhook_event_id = $2;
  RETURN 'delivered';
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.fail_billing_outbox(
  bound_environment public.governance_environment, webhook_event_id uuid, attempt integer
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  queue public.billing_outbox_events;
  backoff_minutes constant integer[] := array[1,2,4,8,16,32,60,60,60];
BEGIN
  queue := commerce_access.billing_lock_queue($1, $2);
  IF NOT commerce_access.billing_live_lease(queue, $3) THEN RETURN 'lost'; END IF;
  IF queue.attempts = 10 THEN
    UPDATE public.billing_outbox_events q SET state = 'dead', lease_until = NULL, claim_txid = NULL,
      failure_code = 'delivery_failed'
      WHERE q.webhook_event_id = $2;
    RETURN 'dead';
  END IF;
  UPDATE public.billing_outbox_events q SET state = 'pending', lease_until = NULL, failure_code = 'delivery_failed',
    claim_txid = NULL, available_at = clock_timestamp() + make_interval(mins => backoff_minutes[queue.attempts])
    WHERE q.webhook_event_id = $2;
  RETURN 'retrying';
END
$$;
--> statement-breakpoint
-- Through 0013 there was no supported dispatch. An existing reference is not
-- affirmative non-dispatch evidence, so leave those imported rows unresolved.
INSERT INTO public.checkout_dispatch_state (checkout_id, dispatch_state)
SELECT c.id, 'not_dispatched' FROM public.checkouts c WHERE c.provider_checkout_ref IS NULL;
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_seed_dispatch()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.checkout_dispatch_state (checkout_id, dispatch_state) VALUES (NEW.id, 'not_dispatched');
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER billing_checkout_dispatch_seed AFTER INSERT ON public.checkouts
  FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_seed_dispatch();
--> statement-breakpoint
CREATE FUNCTION commerce_access.guard_dispatch_evidence()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.checkout_id IS DISTINCT FROM OLD.checkout_id OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at
    OR NEW.updated_at < OLD.updated_at OR NOT (
      (OLD.dispatch_state = 'not_dispatched' AND NEW.dispatch_state = 'dispatch_started_uncertain')
      OR (OLD.dispatch_state = 'dispatch_started_uncertain' AND NEW.dispatch_state = 'dispatched')
    )
  THEN RAISE EXCEPTION 'Invalid checkout dispatch transition' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER billing_dispatch_guard BEFORE UPDATE ON public.checkout_dispatch_state
  FOR EACH ROW EXECUTE FUNCTION commerce_access.guard_dispatch_evidence();
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_assert_dispatch_reference()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.checkout_dispatch_state d JOIN public.checkouts c ON c.id = d.checkout_id
    WHERE d.checkout_id = NEW.checkout_id AND d.provider_checkout_ref IS NOT DISTINCT FROM c.provider_checkout_ref
  ) THEN RAISE EXCEPTION 'Checkout and dispatch references must commit together' USING ERRCODE = '23514'; END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER billing_dispatch_checkout_reference AFTER INSERT OR UPDATE ON public.checkout_dispatch_state
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_assert_dispatch_reference();
--> statement-breakpoint
CREATE TRIGGER billing_dispatch_no_delete BEFORE DELETE ON public.checkout_dispatch_state
  FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER billing_dispatch_no_truncate BEFORE TRUNCATE ON public.checkout_dispatch_state
  FOR EACH STATEMENT EXECUTE FUNCTION commerce_access.billing_reject_mutation();
--> statement-breakpoint
CREATE FUNCTION commerce_access.record_dispatch_transition(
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
    OR ($3 IN ('not_dispatched', 'dispatch_started_uncertain', 'dispatched')) IS NOT TRUE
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

  IF $3 = 'dispatch_started_uncertain' THEN
    PERFORM 1
    FROM public.payment_merchant_accounts merchant
    JOIN public.seller_profiles seller
      ON seller.environment = merchant.environment AND seller.id = merchant.seller_id
    JOIN public.settlement_route_versions route
      ON route.environment = merchant.environment AND route.merchant_account_id = merchant.id
      AND route.seller_id = seller.id AND route.id = purchase.route_version_id
    WHERE merchant.environment = $1 AND merchant.id = merchant_id
      AND merchant.state = 'active' AND seller.state = 'active'
    FOR SHARE OF merchant, seller;
    IF NOT FOUND THEN RETURN QUERY SELECT 'checkout_unresolved'::text, evidence.dispatch_state; RETURN; END IF;
    at_time := clock_timestamp();
  END IF;

  IF purchase.state <> 'pending' OR purchase.provider_checkout_ref IS NOT NULL
    OR ($3 = 'dispatch_started_uncertain' AND (evidence.dispatch_state <> 'not_dispatched' OR purchase.expires_at <= at_time
      OR EXISTS (SELECT 1 FROM public.payments p WHERE p.checkout_id = $2)))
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
CREATE FUNCTION commerce_access.billing_capture_checkout(
  environment public.governance_environment, merchant_id uuid, checkout_ref text
) RETURNS public.checkouts LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT c.* FROM public.checkouts c
  JOIN public.checkout_dispatch_state d ON d.checkout_id = c.id
  JOIN public.payment_merchant_accounts m ON m.id = c.merchant_account_id
  JOIN public.catalog_prices cp ON cp.id = c.catalog_price_id
  JOIN public.catalog_versions cv ON cv.id = cp.catalog_version_id
  JOIN public.settlement_route_versions route ON route.id = c.route_version_id
  WHERE commerce_access.billing_local($1) AND m.environment = $1 AND cv.environment = $1 AND route.environment = $1
    AND c.merchant_account_id = $2 AND route.merchant_account_id = $2 AND cp.route_version_id = route.id
    AND c.provider_checkout_ref = $3 AND d.provider_checkout_ref = $3 AND d.dispatch_state = 'dispatched'
    AND c.state IN ('pending','resolved')
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_capture_problem(
  purchase public.checkouts, fields jsonb, transaction_ref text
) RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF purchase.id IS NULL OR (transaction_ref ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$') IS NOT TRUE THEN
    RETURN 'binding_conflict';
  END IF;
  IF commerce_access.billing_fields('payment.captured', fields) IS NULL THEN RETURN 'financial_conflict'; END IF;
  IF fields->>'tax_treatment' IS DISTINCT FROM 'zero_tax' OR (fields->>'tax_minor')::numeric IS DISTINCT FROM 0::numeric THEN
    RETURN 'unsupported_tax';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.catalog_prices cp JOIN public.settlement_route_versions route ON route.id = cp.route_version_id
    WHERE cp.id = purchase.catalog_price_id AND route.id = purchase.route_version_id
      AND cp.amount_minor = purchase.quoted_amount_minor AND cp.currency = purchase.quoted_currency
      AND route.charge_currency = purchase.quoted_currency
      AND (fields->>'subtotal_minor')::numeric = purchase.quoted_amount_minor
      AND (fields->>'total_minor')::numeric = purchase.quoted_amount_minor
      AND fields->>'currency' = purchase.quoted_currency::text
  ) THEN RETURN 'financial_conflict'; END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_guard_settlement_provenance()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  payment public.payments;
  event public.webhook_events;
  facts jsonb;
  purchase public.checkouts;
  queue public.billing_outbox_events;
  env public.governance_environment;
BEGIN
  IF NEW.application_txid <> txid_current()
    OR NOT EXISTS (
      SELECT 1 FROM public.billing_payment_creations created
      WHERE created.payment_id = NEW.payment_id AND created.created_txid = NEW.application_txid
    )
  THEN RAISE EXCEPTION 'Settlement provenance must bind a payment created in this transaction' USING ERRCODE = '23514'; END IF;

  SELECT p.* INTO payment FROM public.payments p WHERE p.id = NEW.payment_id;
  SELECT e.* INTO event FROM public.webhook_events e WHERE e.id = NEW.webhook_event_id;
  SELECT f.event_fields INTO facts FROM public.billing_event_facts f WHERE f.webhook_event_id = NEW.webhook_event_id;
  IF payment.id IS NULL OR event.id IS NULL OR event.processing_state <> 'received'
    OR event.event_type <> 'payment.captured' OR event.payment_id IS NOT NULL
    OR event.merchant_account_id <> payment.merchant_account_id
    OR event.provider_transaction_ref IS DISTINCT FROM payment.provider_transaction_ref
    OR event.attempts >= coalesce((SELECT q.attempts FROM public.billing_outbox_events q
      WHERE q.webhook_event_id = event.id), 0)
  THEN RAISE EXCEPTION 'Settlement provenance does not match a received capture' USING ERRCODE = '23514'; END IF;

  SELECT m.environment INTO env FROM public.payment_merchant_accounts m WHERE m.id = event.merchant_account_id;
  SELECT c.* INTO purchase FROM commerce_access.billing_capture_checkout(
    env, event.merchant_account_id, facts->>'provider_checkout_ref') c;
  SELECT q.* INTO queue FROM public.billing_outbox_events q WHERE q.webhook_event_id = event.id;
  IF purchase.id IS DISTINCT FROM payment.checkout_id OR purchase.account_id IS DISTINCT FROM payment.account_id
    OR payment.currency IS DISTINCT FROM purchase.quoted_currency
    OR payment.subtotal_minor IS DISTINCT FROM purchase.quoted_amount_minor
    OR payment.tax_minor <> 0 OR payment.total_minor IS DISTINCT FROM purchase.quoted_amount_minor
    OR payment.provider_updated_at IS DISTINCT FROM (facts->>'provider_updated_at')::timestamptz
    OR payment.refund_minor <> 0 OR payment.status NOT IN ('settled', 'requires_resolution')
    OR commerce_access.billing_capture_problem(purchase, facts, event.provider_transaction_ref) IS NOT NULL
    OR NOT commerce_access.billing_live_lease(queue, queue.attempts)
  THEN RAISE EXCEPTION 'Settlement provenance fails frozen capture validation' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER billing_settlement_provenance_guard BEFORE INSERT ON public.billing_settlement_provenance
  FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_guard_settlement_provenance();
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_original_capture(
  environment public.governance_environment, payment public.payments
) RETURNS public.webhook_events LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT event.*
  FROM public.webhook_events event
  JOIN public.billing_event_facts facts ON facts.webhook_event_id = event.id
  JOIN public.billing_settlement_provenance provenance
    ON provenance.payment_id = $2.id AND provenance.webhook_event_id = event.id
  CROSS JOIN LATERAL commerce_access.billing_capture_checkout($1, $2.merchant_account_id,
    facts.event_fields->>'provider_checkout_ref') purchase
  WHERE $2.status IN ('settled', 'requires_resolution', 'disputed', 'refunded')
    AND event.event_type = 'payment.captured' AND event.processing_state = 'processed'
    AND event.payment_id = $2.id AND event.merchant_account_id = $2.merchant_account_id
    AND event.provider_transaction_ref = $2.provider_transaction_ref
    AND purchase.id = $2.checkout_id AND purchase.account_id = $2.account_id
    AND commerce_access.billing_capture_problem(purchase, facts.event_fields, event.provider_transaction_ref) IS NULL
    AND $2.tax_minor = 0 AND $2.currency = purchase.quoted_currency
    AND $2.total_minor = purchase.quoted_amount_minor AND $2.subtotal_minor = purchase.quoted_amount_minor
    AND $2.refund_minor BETWEEN 0 AND $2.total_minor
    AND $2.provider_updated_at >= (facts.event_fields->>'provider_updated_at')::timestamptz
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_grant_recorded(payment uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.access_grants grant_row
    JOIN public.access_grant_events evidence
      ON evidence.grant_id = grant_row.id AND evidence.payment_id = grant_row.payment_id
      AND evidence.account_id = grant_row.account_id
    JOIN public.webhook_events capture ON capture.payment_id = grant_row.payment_id
      AND capture.event_type = 'payment.captured' AND capture.processing_state = 'processed'
      AND capture.payload_digest = evidence.evidence_digest
    WHERE grant_row.payment_id = $1 AND evidence.event_type = 'granted' AND evidence.authority = 'settlement'
      AND evidence.event_ref = $1::text AND evidence.case_ref = $1::text
  )
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_access.activation_settlement(
  bound_environment public.governance_environment, payment_id uuid
) RETURNS TABLE (event_ref text, evidence_digest bytea, verified_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT event.provider_event_id, event.payload_digest, event.processed_at
  FROM public.payments payment
  CROSS JOIN LATERAL commerce_access.billing_original_capture($1, payment) event
  WHERE payment.id = $2 AND payment.status = 'settled' AND event.id IS NOT NULL
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_guard_payment()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  env public.governance_environment;
  capture_id uuid;
BEGIN
  IF ((NEW.status = 'refunded') = (NEW.refund_minor = NEW.total_minor)) IS NOT TRUE THEN
    RAISE EXCEPTION 'Inconsistent billing refund state' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('settled','requires_resolution') OR NEW.refund_minor <> 0 THEN
      RAISE EXCEPTION 'Invalid initial payment state' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  SELECT m.environment INTO env FROM public.payment_merchant_accounts m WHERE m.id = OLD.merchant_account_id;
  SELECT c.id INTO capture_id FROM commerce_access.billing_original_capture(env, OLD) c;
  IF capture_id IS NULL OR NEW.refund_minor < OLD.refund_minor OR NEW.provider_updated_at < OLD.provider_updated_at
    OR NOT (
      (OLD.status = 'settled' AND NEW.status IN ('settled','disputed','refunded')
        AND NEW.provider_updated_at > OLD.provider_updated_at)
      OR (OLD.status = 'requires_resolution' AND NEW.status = 'settled'
        AND NEW.provider_updated_at = OLD.provider_updated_at AND NEW.refund_minor = OLD.refund_minor)
      OR (OLD.status IN ('requires_resolution','disputed') AND NEW.status = 'refunded'
        AND NEW.provider_updated_at > OLD.provider_updated_at)
    )
  THEN RAISE EXCEPTION 'Unauthorized billing transition' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER billing_payment_state_guard BEFORE INSERT OR UPDATE ON public.payments
  FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_guard_payment();
--> statement-breakpoint
-- Deferred because the payment and the receipt binding reference each other, and
-- activate_pass consumes a staged settled row before it creates the grant.
CREATE FUNCTION commerce_access.billing_assert_payment()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  final_payment public.payments;
  env public.governance_environment;
  capture_id uuid;
BEGIN
  SELECT p.* INTO STRICT final_payment FROM public.payments p WHERE p.id = NEW.id;
  SELECT m.environment INTO env FROM public.payment_merchant_accounts m WHERE m.id = final_payment.merchant_account_id;
  SELECT c.id INTO capture_id FROM commerce_access.billing_original_capture(env, final_payment) c;
  IF capture_id IS NULL
    OR (final_payment.status = 'settled' AND NOT commerce_access.billing_grant_recorded(final_payment.id))
  THEN RAISE EXCEPTION 'Payment lacks committed billing evidence' USING ERRCODE = '23514'; END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER billing_payment_evidence AFTER INSERT OR UPDATE ON public.payments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_access.billing_assert_payment();
--> statement-breakpoint
CREATE FUNCTION commerce_access.guard_checkout_resolution()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.provider_checkout_ref IS DISTINCT FROM NEW.provider_checkout_ref AND NOT (
    OLD.provider_checkout_ref IS NULL AND OLD.state = 'pending' AND EXISTS (
      SELECT 1 FROM public.checkout_dispatch_state d WHERE d.checkout_id = OLD.id
        AND d.dispatch_state = 'dispatched' AND d.provider_checkout_ref = NEW.provider_checkout_ref
    )
  ) THEN RAISE EXCEPTION 'Checkout reference lacks durable dispatch evidence' USING ERRCODE = '23514'; END IF;
  IF OLD.state = NEW.state THEN RETURN NEW; END IF;

  IF OLD.state = 'pending' AND NEW.state = 'unfulfilled' AND OLD.provider_checkout_ref IS NULL
    AND NEW.provider_checkout_ref IS NULL AND OLD.expires_at <= clock_timestamp() AND OLD.expires_at = NEW.expires_at
    AND EXISTS (
      SELECT 1 FROM public.checkout_dispatch_state d WHERE d.checkout_id = OLD.id
        AND d.dispatch_state = 'not_dispatched' AND d.updated_at < transaction_timestamp()
    ) AND NOT EXISTS (SELECT 1 FROM public.payments p WHERE p.checkout_id = OLD.id)
  THEN RETURN NEW; END IF;

  IF OLD.state = 'pending' AND NEW.state = 'resolved' AND EXISTS (
    SELECT 1 FROM public.payments p JOIN public.payment_merchant_accounts m ON m.id = p.merchant_account_id
    CROSS JOIN LATERAL commerce_access.billing_original_capture(m.environment, p) event
    WHERE p.checkout_id = OLD.id AND event.id IS NOT NULL
      AND (p.status = 'refunded' OR (p.status = 'settled' AND commerce_access.billing_grant_recorded(p.id)))
  ) THEN RETURN NEW; END IF;

  RAISE EXCEPTION 'Checkout resolution lacks authoritative evidence' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
CREATE TRIGGER billing_checkout_resolution BEFORE UPDATE ON public.checkouts
  FOR EACH ROW EXECUTE FUNCTION commerce_access.guard_checkout_resolution();
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_finish_receipt(
  event_id uuid, attempt integer, state text, reason text, bound_payment uuid
) RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.webhook_events event SET processing_state = $3, attempts = $2, last_error_code = $4,
    payment_id = $5, processed_at = CASE WHEN $3 = 'processed' THEN clock_timestamp() END
    WHERE event.id = $1 AND event.processing_state = 'received' AND event.attempts < $2;
  IF NOT FOUND THEN RAISE EXCEPTION 'Billing receipt attempt is no longer applicable' USING ERRCODE = '40001'; END IF;
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_assert_live_lease(queue public.billing_outbox_events, attempt integer)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT commerce_access.billing_live_lease(queue, attempt) THEN
    RAISE EXCEPTION 'Billing lease expired during application' USING ERRCODE = '40001';
  END IF;
END
$$;
--> statement-breakpoint
-- Preserve the 0012 ABI and privileges while classifying the final activation check.
CREATE OR REPLACE FUNCTION commerce_access.activate_pass(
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
  final_account_allowed boolean;
  final_controls_allowed boolean;
  final_witness_matches boolean;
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
  final_account_allowed := EXISTS (
    SELECT 1 FROM public.accounts a
    WHERE a.id = chain.account_id AND a.state = 'active' AND a.deleted_at IS NULL
  );
  final_witness_matches := EXISTS (
    SELECT 1 FROM commerce_access.activation_settlement(bound_environment, activate_pass.payment_id) settlement
    WHERE settlement.event_ref IS NOT DISTINCT FROM witness.event_ref
      AND settlement.evidence_digest IS NOT DISTINCT FROM witness.evidence_digest
      AND settlement.verified_at IS NOT DISTINCT FROM witness.verified_at
  );
  final_controls_allowed := EXISTS (
    SELECT 1 FROM commerce_access.activation_controls_allow(bound_environment, chain.account_id) ctl
    WHERE ctl.allowed IS TRUE
  );
  IF replay AND (NOT final_account_allowed OR NOT final_controls_allowed OR NOT final_witness_matches) THEN
    RETURN QUERY SELECT 'authority_unavailable'::text, NULL::uuid, NULL::uuid, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;
  IF NOT final_witness_matches THEN
    RAISE EXCEPTION 'Pass activation failed at the final write boundary' USING ERRCODE = '40001';
  END IF;
  IF NOT final_account_allowed OR NOT final_controls_allowed THEN
    RAISE EXCEPTION 'Pass activation denied by final live controls' USING ERRCODE = 'P6603';
  END IF;

  IF replay THEN
    RETURN QUERY SELECT 'granted'::text, existing.id, existing.account_id, existing.starts_at, existing.ends_at;
    RETURN;
  END IF;
  RETURN QUERY SELECT 'granted'::text, new_grant_id, chain.account_id, now_ts, now_ts + interval '720 hours';
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.settle_verified_event(
  bound_environment public.governance_environment, merchant_account_id uuid, provider_event_id text,
  expected_payment_id uuid DEFAULT NULL, delivery_attempt integer DEFAULT NULL
) RETURNS TABLE (outcome text, payment_id uuid, grant_id uuid, checkout_state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  receipt public.webhook_events;
  facts jsonb;
  purchase public.checkouts;
  existing public.payments;
  original_id uuid;
  same_transaction uuid;
  same_checkout uuid;
  queue public.billing_outbox_events;
  payment_key uuid;
  locked_checkout uuid;
  activated record;
  problem text;
  deferred_activation boolean := false;
  activation_error text;
BEGIN
  IF NOT commerce_access.billing_local($1) OR $2 IS NULL OR (octet_length($3) BETWEEN 1 AND 256) IS NOT TRUE THEN
    RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid, NULL::text; RETURN;
  END IF;
  SELECT e.* INTO receipt FROM public.webhook_events e
    JOIN public.payment_merchant_accounts m ON m.id = e.merchant_account_id
    WHERE m.environment = $1 AND e.merchant_account_id = $2 AND e.provider_event_id = $3;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::uuid, NULL::text; RETURN; END IF;
  IF receipt.event_type <> 'payment.captured' THEN
    RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid, NULL::text; RETURN;
  END IF;
  SELECT f.event_fields INTO facts FROM public.billing_event_facts f WHERE f.webhook_event_id = receipt.id;
  SELECT c.* INTO purchase
    FROM commerce_access.billing_capture_checkout($1, $2, facts->>'provider_checkout_ref') c;

  IF purchase.id IS NOT NULL THEN
    -- Lock even an inactive account. Existing verified money must become an
    -- obligation when activate_pass denies the live account state.
    PERFORM 1 FROM public.accounts a WHERE a.id = purchase.account_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Pinned billing account unavailable' USING ERRCODE = '40001'; END IF;
    PERFORM 1 FROM public.checkouts c WHERE c.id = purchase.id FOR UPDATE;
    locked_checkout := purchase.id;
  END IF;

  -- A provider transaction may be re-emitted against a different claimed
  -- checkout/account. Serialize its lookup before any original receipt lock.
  IF receipt.provider_transaction_ref IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'resume-studio:billing:' || $2::text || ':' || receipt.provider_transaction_ref, 0));
  END IF;
  SELECT e.* INTO STRICT receipt FROM public.webhook_events e WHERE e.id = receipt.id FOR UPDATE;
  IF receipt.processing_state = 'quarantined' THEN
    RETURN QUERY SELECT 'event_quarantined'::text, NULL::uuid, NULL::uuid, NULL::text; RETURN;
  ELSIF receipt.processing_state = 'ignored' THEN
    RETURN QUERY SELECT 'ignored'::text, NULL::uuid, NULL::uuid, NULL::text; RETURN;
  END IF;
  -- Use the same immutable evidence to resolve the checkout after the lock wait.
  SELECT c.* INTO purchase
    FROM commerce_access.billing_capture_checkout($1, $2, facts->>'provider_checkout_ref') c;
  IF purchase.id IS DISTINCT FROM locked_checkout THEN
    RETURN QUERY SELECT 'checkout_unresolved'::text, NULL::uuid, NULL::uuid, NULL::text; RETURN;
  END IF;
  IF purchase.id IS NOT NULL THEN
    SELECT p.id INTO same_checkout FROM public.payments p WHERE p.checkout_id = purchase.id;
  END IF;
  SELECT p.id INTO same_transaction FROM public.payments p
    WHERE p.merchant_account_id = $2 AND p.provider_transaction_ref = receipt.provider_transaction_ref;
  SELECT p.* INTO existing FROM public.payments p WHERE p.id = coalesce(same_checkout, same_transaction);
  IF existing.id IS NOT NULL THEN
    SELECT e.id INTO original_id FROM commerce_access.billing_original_capture($1, existing) e;
  END IF;

  IF receipt.processing_state = 'received' THEN
    queue := commerce_access.billing_lock_queue($1, receipt.id);
    IF NOT commerce_access.billing_live_lease(queue, $5) OR receipt.attempts >= coalesce($5, 0) THEN
      RETURN QUERY SELECT 'lost'::text, NULL::uuid, NULL::uuid, NULL::text; RETURN;
    END IF;

    IF $4 IS NOT NULL THEN
      RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid, NULL::text; RETURN;
    END IF;

    problem := commerce_access.billing_capture_problem(purchase, facts, receipt.provider_transaction_ref);
    IF existing.id IS NOT NULL AND original_id IS NULL THEN
      problem := 'legacy_payment';
    ELSIF existing.id IS NOT NULL AND (
      existing.checkout_id IS DISTINCT FROM purchase.id OR existing.merchant_account_id IS DISTINCT FROM $2
      OR existing.provider_transaction_ref IS DISTINCT FROM receipt.provider_transaction_ref
      OR (same_checkout IS NOT NULL AND same_transaction IS NOT NULL AND same_checkout <> same_transaction)
    ) THEN
      problem := 'binding_conflict';
    END IF;

    IF problem IS NOT NULL THEN
      PERFORM commerce_access.billing_finish_receipt(receipt.id, $5, 'quarantined', problem, NULL);
      PERFORM commerce_access.billing_assert_live_lease(queue, $5);
      RETURN QUERY SELECT problem, NULL::uuid, NULL::uuid, NULL::text; RETURN;
    END IF;
    IF existing.id IS NOT NULL THEN
      PERFORM commerce_access.billing_finish_receipt(receipt.id, $5, 'ignored', NULL, NULL);
      PERFORM commerce_access.billing_assert_live_lease(queue, $5);
      RETURN QUERY SELECT 'ignored'::text, NULL::uuid, NULL::uuid, NULL::text; RETURN;
    END IF;
    payment_key := gen_random_uuid();
  ELSE
    IF existing.id IS NULL OR original_id IS NULL THEN
      RETURN QUERY SELECT 'legacy_payment'::text, NULL::uuid, NULL::uuid, NULL::text; RETURN;
    END IF;
    IF receipt.payment_id IS DISTINCT FROM existing.id OR original_id IS DISTINCT FROM receipt.id
      OR ($4 IS NOT NULL AND $4 <> existing.id)
    THEN RETURN QUERY SELECT 'conflict'::text, NULL::uuid, NULL::uuid, NULL::text; RETURN; END IF;
    payment_key := existing.id;
    IF existing.status = 'settled' THEN
      IF NOT commerce_access.billing_grant_recorded(payment_key) THEN
        RETURN QUERY SELECT 'authority_unavailable'::text, NULL::uuid, NULL::uuid, NULL::text; RETURN;
      END IF;
      SELECT grant_result.* INTO STRICT activated FROM commerce_access.activate_pass($1, payment_key) grant_result;
      RETURN QUERY SELECT
        (CASE WHEN activated.outcome = 'granted' THEN 'settled' ELSE activated.outcome END)::text,
        CASE WHEN activated.outcome = 'granted' THEN payment_key END,
        activated.grant_id, CASE WHEN activated.outcome = 'granted' THEN purchase.state END;
      RETURN;
    ELSIF existing.status <> 'requires_resolution' THEN
      RETURN QUERY SELECT 'conflict'::text, NULL::uuid, NULL::uuid, NULL::text; RETURN;
    END IF;
    queue := commerce_access.billing_lock_queue($1, receipt.id);
    IF $4 IS DISTINCT FROM payment_key OR queue.state IS DISTINCT FROM 'delivered' OR NOT EXISTS (
      SELECT 1 FROM public.billing_outbox_delivery_commits committed
      WHERE committed.webhook_event_id = receipt.id AND committed.attempts = queue.attempts
        AND committed.committed_txid <> txid_current()
    ) THEN
      RETURN QUERY SELECT 'requires_resolution'::text, payment_key, NULL::uuid, purchase.state; RETURN;
    END IF;
  END IF;

  BEGIN
    IF receipt.processing_state = 'received' THEN
      INSERT INTO public.payments (id, checkout_id, account_id, merchant_account_id, provider_transaction_ref,
        currency, subtotal_minor, tax_minor, total_minor, refund_minor, status, provider_updated_at, settled_at)
      VALUES (payment_key, purchase.id, purchase.account_id, $2, receipt.provider_transaction_ref,
        purchase.quoted_currency, purchase.quoted_amount_minor, 0, purchase.quoted_amount_minor, 0,
        'settled', (facts->>'provider_updated_at')::timestamptz, clock_timestamp());
      INSERT INTO public.billing_settlement_provenance (payment_id, webhook_event_id, application_txid)
        VALUES (payment_key, receipt.id, txid_current());
      PERFORM commerce_access.billing_finish_receipt(receipt.id, $5, 'processed', NULL, payment_key);
    ELSE
      UPDATE public.payments p SET status = 'settled', settled_at = clock_timestamp() WHERE p.id = payment_key;
    END IF;
    BEGIN
      SELECT grant_result.* INTO STRICT activated FROM commerce_access.activate_pass($1, payment_key) grant_result;
    EXCEPTION WHEN SQLSTATE 'P6603' THEN
      GET STACKED DIAGNOSTICS activation_error = MESSAGE_TEXT;
      IF activation_error IS DISTINCT FROM 'Pass activation denied by final live controls' THEN RAISE; END IF;
      deferred_activation := true;
      RAISE EXCEPTION 'Billing activation deferred' USING ERRCODE = 'P6601';
    END;
    IF activated.outcome IN ('active_pass', 'access_denied', 'authority_unavailable') THEN
      deferred_activation := true;
      RAISE EXCEPTION 'Billing activation deferred' USING ERRCODE = 'P6601';
    ELSIF activated.outcome IS DISTINCT FROM 'granted' THEN
      RAISE EXCEPTION 'Unexpected billing activation outcome' USING ERRCODE = '40001';
    END IF;
    UPDATE public.checkouts c SET state = 'resolved', updated_at = clock_timestamp()
      WHERE c.id = purchase.id AND c.state = 'pending';
  EXCEPTION WHEN SQLSTATE 'P6601' THEN
    IF NOT deferred_activation THEN RAISE; END IF;
  END;

  IF deferred_activation THEN
    IF receipt.processing_state = 'received' THEN
      INSERT INTO public.payments (id, checkout_id, account_id, merchant_account_id, provider_transaction_ref,
        currency, subtotal_minor, tax_minor, total_minor, refund_minor, status, provider_updated_at)
      VALUES (payment_key, purchase.id, purchase.account_id, $2, receipt.provider_transaction_ref,
        purchase.quoted_currency, purchase.quoted_amount_minor, 0, purchase.quoted_amount_minor, 0,
        'requires_resolution', (facts->>'provider_updated_at')::timestamptz);
      INSERT INTO public.billing_settlement_provenance (payment_id, webhook_event_id, application_txid)
        VALUES (payment_key, receipt.id, txid_current());
      PERFORM commerce_access.billing_finish_receipt(receipt.id, $5, 'processed', NULL, payment_key);
    END IF;
    IF receipt.processing_state = 'received' THEN PERFORM commerce_access.billing_assert_live_lease(queue, $5); END IF;
    RETURN QUERY SELECT 'requires_resolution'::text, payment_key, NULL::uuid, purchase.state;
  ELSE
    IF receipt.processing_state = 'received' THEN PERFORM commerce_access.billing_assert_live_lease(queue, $5); END IF;
    RETURN QUERY SELECT 'settled'::text, payment_key, activated.grant_id, 'resolved'::text;
  END IF;
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.billing_apply_provider_state(
  environment public.governance_environment, merchant_id uuid, event_ref text, expected_kind text,
  expected_updated_at timestamptz, expected_case_ref text, expected_refund bigint, expected_currency char(3), attempt integer
) RETURNS TABLE (outcome text, payment_id uuid, refund_minor bigint, status text)
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  receipt public.webhook_events;
  payment public.payments;
  facts jsonb;
  canonical uuid;
  queue public.billing_outbox_events;
  target_status text;
  target_refund bigint;
  updated_at timestamptz;
  disposition text := 'processed';
  problem text;
BEGIN
  IF NOT commerce_access.billing_local($1) OR $2 IS NULL OR (octet_length($3) BETWEEN 1 AND 256) IS NOT TRUE THEN
    RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::bigint, NULL::text; RETURN;
  END IF;
  SELECT e.* INTO receipt FROM public.webhook_events e
    JOIN public.payment_merchant_accounts m ON m.id = e.merchant_account_id
    WHERE m.environment = $1 AND e.merchant_account_id = $2 AND e.provider_event_id = $3;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::bigint, NULL::text; RETURN; END IF;
  SELECT f.event_fields INTO facts FROM public.billing_event_facts f WHERE f.webhook_event_id = receipt.id;
  IF receipt.event_type IS DISTINCT FROM $4 OR commerce_access.billing_fields($4, facts) IS NULL
    OR facts->>'case_ref' IS DISTINCT FROM $6
    OR (facts->>'provider_updated_at')::timestamptz IS DISTINCT FROM $5
    OR ($4 = 'payment.refunded' AND ((facts->>'refund_amount_minor')::numeric IS DISTINCT FROM $7::numeric
      OR facts->>'currency' IS DISTINCT FROM $8::text))
  THEN RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::bigint, NULL::text; RETURN; END IF;

  SELECT p.* INTO payment FROM public.payments p
    WHERE p.merchant_account_id = $2 AND p.provider_transaction_ref = receipt.provider_transaction_ref;
  IF FOUND THEN
    PERFORM 1 FROM public.accounts a WHERE a.id = payment.account_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Pinned billing account unavailable' USING ERRCODE = '40001'; END IF;
    PERFORM 1 FROM public.checkouts c WHERE c.id = payment.checkout_id FOR UPDATE;
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'resume-studio:billing:' || $2::text || ':' || receipt.provider_transaction_ref, 0));
    SELECT p.* INTO STRICT payment FROM public.payments p WHERE p.id = payment.id FOR UPDATE;
    SELECT event.id INTO canonical FROM commerce_access.billing_original_capture($1, payment) event;
  END IF;
  SELECT e.* INTO STRICT receipt FROM public.webhook_events e WHERE e.id = receipt.id FOR UPDATE;
  IF receipt.processing_state = 'processed' THEN
    IF canonical IS NULL OR receipt.payment_id IS DISTINCT FROM payment.id THEN
      RETURN QUERY SELECT 'legacy_payment'::text, NULL::uuid, NULL::bigint, NULL::text;
    ELSE
      RETURN QUERY SELECT 'duplicate'::text, payment.id, payment.refund_minor, payment.status;
    END IF;
    RETURN;
  ELSIF receipt.processing_state <> 'received' THEN
    RETURN QUERY SELECT
      (CASE WHEN receipt.processing_state = 'quarantined' THEN 'event_quarantined' ELSE 'ignored' END)::text,
      NULL::uuid, NULL::bigint, NULL::text;
    RETURN;
  END IF;
  queue := commerce_access.billing_lock_queue($1, receipt.id);
  IF NOT commerce_access.billing_live_lease(queue, $9) OR receipt.attempts >= coalesce($9, 0) THEN
    RETURN QUERY SELECT 'lost'::text, NULL::uuid, NULL::bigint, NULL::text; RETURN;
  END IF;

  IF payment.id IS NULL THEN
    IF $4 = 'dispute.won' THEN
      PERFORM commerce_access.billing_finish_receipt(receipt.id, $9, 'received', 'authority_unavailable', NULL);
      UPDATE public.billing_outbox_events q SET state = 'pending', lease_until = NULL, claim_txid = NULL,
        delivered_at = NULL, failure_code = NULL WHERE q.webhook_event_id = receipt.id;
      RETURN QUERY SELECT 'authority_unavailable'::text, NULL::uuid, NULL::bigint, NULL::text; RETURN;
    END IF;
    -- No account was locked. Even if a capture arrived concurrently, defer to
    -- the next attempt rather than acquiring #2 after the receipt or delivery.
    PERFORM commerce_access.billing_finish_receipt(receipt.id, $9, 'received', 'checkout_unresolved', NULL);
    PERFORM commerce_access.billing_assert_live_lease(queue, $9);
    RETURN QUERY SELECT 'checkout_unresolved'::text, NULL::uuid, NULL::bigint, NULL::text; RETURN;
  END IF;

  target_status := payment.status;
  target_refund := payment.refund_minor;
  updated_at := (facts->>'provider_updated_at')::timestamptz;
  IF canonical IS NULL THEN
    problem := 'legacy_payment';
  ELSIF updated_at <= payment.provider_updated_at OR payment.status = 'refunded' THEN
    disposition := 'ignored';
  ELSIF $4 = 'payment.refunded' THEN
    -- The internal fact is a verified cumulative refund amount. Provider
    -- events containing a delta need an independently verified total in 7.8.
    IF $8 IS DISTINCT FROM payment.currency OR $7 NOT BETWEEN payment.refund_minor AND payment.total_minor
      OR ($7 < payment.total_minor AND payment.status <> 'settled')
    THEN problem := 'financial_conflict';
    ELSIF $7 = payment.refund_minor THEN
      disposition := 'ignored';
    ELSE
      target_refund := $7;
      IF $7 = payment.total_minor THEN target_status := 'refunded'; END IF;
    END IF;
  ELSIF $4 = 'dispute.opened' THEN
    IF payment.status = 'settled' THEN target_status := 'disputed';
    ELSIF payment.status = 'disputed' THEN disposition := 'ignored';
    ELSE problem := 'binding_conflict';
    END IF;
  ELSIF $4 = 'dispute.won' THEN
    PERFORM commerce_access.billing_finish_receipt(receipt.id, $9, 'received', 'authority_unavailable', NULL);
    UPDATE public.billing_outbox_events q SET state = 'pending', lease_until = NULL, claim_txid = NULL,
      delivered_at = NULL, failure_code = NULL WHERE q.webhook_event_id = receipt.id;
    RETURN QUERY SELECT 'authority_unavailable'::text, NULL::uuid, NULL::bigint, NULL::text; RETURN;
  ELSIF $4 = 'dispute.lost' THEN
    target_status := 'refunded';
    target_refund := payment.total_minor;
  ELSE
    -- The 13.1-owned resolution and restoration authority does not exist here.
    PERFORM commerce_access.billing_finish_receipt(receipt.id, $9, 'received', 'authority_unavailable', NULL);
    PERFORM commerce_access.billing_assert_live_lease(queue, $9);
    RETURN QUERY SELECT 'authority_unavailable'::text, NULL::uuid, NULL::bigint, NULL::text; RETURN;
  END IF;

  IF problem IS NOT NULL THEN
    PERFORM commerce_access.billing_finish_receipt(receipt.id, $9, 'quarantined', problem, NULL);
    PERFORM commerce_access.billing_assert_live_lease(queue, $9);
    RETURN QUERY SELECT problem, NULL::uuid, NULL::bigint, NULL::text; RETURN;
  END IF;
  IF disposition = 'ignored' THEN
    PERFORM commerce_access.billing_finish_receipt(receipt.id, $9, 'ignored', NULL, NULL);
    PERFORM commerce_access.billing_assert_live_lease(queue, $9);
    RETURN QUERY SELECT 'ignored'::text, NULL::uuid, NULL::bigint, NULL::text; RETURN;
  END IF;

  UPDATE public.payments p SET status = target_status, refund_minor = target_refund,
    provider_updated_at = updated_at WHERE p.id = payment.id;
  PERFORM commerce_access.billing_finish_receipt(receipt.id, $9, 'processed', NULL, payment.id);
  IF target_status = 'refunded' THEN
    UPDATE public.checkouts c SET state = 'resolved', updated_at = clock_timestamp()
      WHERE c.id = payment.checkout_id AND c.state = 'pending';
  END IF;
  PERFORM commerce_access.billing_assert_live_lease(queue, $9);
  RETURN QUERY SELECT 'processed'::text, payment.id, target_refund, target_status;
END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.apply_verified_refund_state(
  bound_environment public.governance_environment, merchant_account_id uuid, provider_event_id text,
  refund_amount_minor bigint, currency char(3), provider_updated_at timestamptz, case_ref text, delivery_attempt integer
) RETURNS TABLE (outcome text, payment_id uuid, refund_minor bigint, status text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT * FROM commerce_access.billing_apply_provider_state($1, $2, $3, 'payment.refunded', $6, $7, $4, $5, $8)
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.apply_verified_dispute_state(
  bound_environment public.governance_environment, merchant_account_id uuid, provider_event_id text,
  dispute_outcome text, provider_updated_at timestamptz, case_ref text, delivery_attempt integer
) RETURNS TABLE (outcome text, payment_id uuid, status text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT result.outcome, result.payment_id, result.status FROM commerce_access.billing_apply_provider_state(
    $1, $2, $3, CASE $4 WHEN 'opened' THEN 'dispute.opened' WHEN 'won' THEN 'dispute.won' WHEN 'lost' THEN 'dispute.lost' END,
    $5, $6, NULL, NULL, $7) result
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.read_billing_obligations(bound_environment public.governance_environment, row_limit integer)
RETURNS TABLE (kind text, record_id uuid, first_observed_at timestamptz, reason text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH merchant_ids AS MATERIALIZED (
    SELECT m.id FROM public.payment_merchant_accounts m WHERE m.environment = $1 AND commerce_access.billing_local($1)
  ), obligations AS (
    SELECT 'payment'::text, p.id, p.created_at, 'requires_resolution'::text
      FROM public.payments p WHERE p.merchant_account_id IN (SELECT id FROM merchant_ids) AND p.status = 'requires_resolution'
    UNION ALL
    SELECT 'receipt', e.id, e.received_at, coalesce(e.last_error_code, 'processing_pending')
      FROM public.webhook_events e WHERE e.merchant_account_id IN (SELECT id FROM merchant_ids)
        AND (e.processing_state = 'quarantined' OR (e.processing_state = 'received' AND e.received_at <= clock_timestamp()))
    UNION ALL
    SELECT 'conflict', f.id, f.received_at, 'identity_conflict'
      FROM public.billing_event_conflicts f JOIN public.webhook_events e ON e.id = f.original_event_id
      WHERE e.merchant_account_id IN (SELECT id FROM merchant_ids)
    UNION ALL
    SELECT 'delivery', q.webhook_event_id, q.created_at, 'delivery_failed'
      FROM public.billing_outbox_events q JOIN public.webhook_events e ON e.id = q.webhook_event_id
      WHERE e.merchant_account_id IN (SELECT id FROM merchant_ids) AND q.state = 'dead'
    UNION ALL
    SELECT 'checkout', c.id, c.created_at,
      CASE WHEN d.checkout_id IS NULL THEN 'dispatch_evidence_missing'
        WHEN d.dispatch_state = 'dispatch_started_uncertain' THEN 'dispatch_uncertain' ELSE 'checkout_unresolved' END
      FROM public.checkouts c LEFT JOIN public.checkout_dispatch_state d ON d.checkout_id = c.id
      WHERE c.state = 'pending' AND c.merchant_account_id IN (SELECT id FROM merchant_ids)
        AND (d.checkout_id IS NULL OR d.dispatch_state = 'dispatch_started_uncertain'
          OR (d.dispatch_state = 'dispatched' AND c.expires_at <= clock_timestamp()))
  )
  SELECT * FROM obligations ORDER BY 3, 2, 1 LIMIT CASE WHEN $2 BETWEEN 1 AND 100 THEN $2 ELSE 0 END
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.read_ledger_comparison(bound_environment public.governance_environment, since timestamptz)
RETURNS TABLE (merchant_account_id uuid, event_id uuid, provider_event_id text, provider_transaction_ref text,
  event_type text, payment_id uuid, observed_at timestamptz, disposition text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT m.id, e.id, e.provider_event_id, e.provider_transaction_ref, e.event_type,
    CASE WHEN original.id IS NOT NULL THEN p.id END, e.received_at,
    CASE WHEN e.processing_state = 'processed' THEN coalesce(
      CASE WHEN original.id IS NOT NULL THEN p.status END, 'legacy_payment') ELSE e.processing_state END
  FROM public.webhook_events e JOIN public.payment_merchant_accounts m ON m.id = e.merchant_account_id
  LEFT JOIN public.payments p ON p.id = e.payment_id AND p.merchant_account_id = m.id
  LEFT JOIN LATERAL commerce_access.billing_original_capture($1, p) original ON p.id IS NOT NULL
  WHERE m.environment = $1 AND commerce_access.billing_local($1) AND isfinite($2) AND e.received_at >= $2
  ORDER BY e.received_at, e.id
$$;
--> statement-breakpoint
-- Revoke default PUBLIC execution before exposing the narrowly scoped surface.
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'commerce_access' AND (starts_with(p.proname, 'billing_')
      OR p.proname IN ('guard_dispatch_evidence','guard_checkout_resolution','record_verified_event',
        'settle_verified_event','apply_verified_refund_state','apply_verified_dispute_state','record_dispatch_transition',
        'claim_billing_outbox','read_claimed_billing_event','complete_billing_outbox','fail_billing_outbox',
        'read_billing_obligations','read_ledger_comparison'))
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, resume_commerce_runtime, resume_governance_runtime,
      resume_governance_bootstrap, resume_governance_publish, resume_governance_authority,
      resume_identity_runtime, resume_privacy_runtime, resume_eligibility_runtime, resume_policy_runtime', f);
  END LOOP;
END
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION
  commerce_access.settle_verified_event(public.governance_environment, uuid, text, uuid, integer),
  commerce_access.apply_verified_refund_state(public.governance_environment, uuid, text, bigint, char, timestamptz, text, integer),
  commerce_access.apply_verified_dispute_state(public.governance_environment, uuid, text, text, timestamptz, text, integer),
  commerce_access.record_dispatch_transition(public.governance_environment, uuid, text, text),
  commerce_access.claim_billing_outbox(public.governance_environment, integer),
  commerce_access.read_claimed_billing_event(public.governance_environment, uuid, integer),
  commerce_access.complete_billing_outbox(public.governance_environment, uuid, integer),
  commerce_access.fail_billing_outbox(public.governance_environment, uuid, integer),
  commerce_access.read_billing_obligations(public.governance_environment, integer),
  commerce_access.read_ledger_comparison(public.governance_environment, timestamptz)
TO resume_commerce_runtime;
