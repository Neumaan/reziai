-- An existing payment must resolve its session through the original settling
-- receipt and immutable dispatched checkout. A row with no session means a
-- payment exists without canonical provenance. No row means no payment yet.
CREATE FUNCTION commerce_access.dodo_comparison_session(
  environment public.governance_environment, merchant_id uuid, transaction_ref text
) RETURNS TABLE (session_ref text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT pin.provider_checkout_ref
  FROM public.payments p
  LEFT JOIN LATERAL (
    SELECT c.provider_checkout_ref
    FROM commerce_access.billing_original_capture($1, p) original
    JOIN public.checkouts c ON c.id = p.checkout_id
    WHERE original.id IS NOT NULL
  ) pin ON true
  WHERE p.merchant_account_id = $2 AND p.provider_transaction_ref = $3
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.dodo_comparison_session_matches(
  scope commerce_access.provider_verifier_logins, merchant_id uuid, evidence jsonb
) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce((
    SELECT (pin.session_ref = evidence->>'comparison_checkout_ref') IS TRUE
    FROM commerce_access.dodo_comparison_session(scope.environment,
      merchant_id, evidence->>'transaction_ref') pin
  ), evidence->>'disposition' = 'observed' OR evidence->>'event_type' = 'payment.captured')
$$;
--> statement-breakpoint
ALTER FUNCTION commerce_access.read_dodo_invocation_target(text, uuid) RENAME TO read_dodo_invocation_target_0017;
--> statement-breakpoint
ALTER FUNCTION commerce_access.record_dodo_evidence(uuid, uuid, jsonb) RENAME TO record_dodo_evidence_0017;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.read_dodo_invocation_target_0017(text, uuid),
  commerce_access.record_dodo_evidence_0017(uuid, uuid, jsonb),
  commerce_access.dodo_comparison_session(public.governance_environment, uuid, text),
  commerce_access.dodo_comparison_session_matches(commerce_access.provider_verifier_logins, uuid, jsonb)
  FROM PUBLIC, resume_provider_verifier, resume_commerce_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_access.read_dodo_invocation_target(target_kind text, local_id uuid)
RETURNS TABLE (kind text, merchant_account_id uuid, provider_checkout_ref text, provider_transaction_ref text,
  checkout_request_id uuid, route_version_id uuid, catalog_price_id uuid, amount_minor bigint, currency char(3),
  provider_product_ref text, quote_expires_at_utc text, dispatch_updated_at_utc text, binding_generation bigint,
  publication_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT t.kind, t.merchant_account_id, coalesce(t.provider_checkout_ref, pin.session_ref),
    t.provider_transaction_ref, t.checkout_request_id, t.route_version_id, t.catalog_price_id, t.amount_minor,
    t.currency, t.provider_product_ref, t.quote_expires_at_utc, t.dispatch_updated_at_utc,
    t.binding_generation, t.publication_id
  FROM commerce_access.read_dodo_invocation_target_0017($1, $2) t
  CROSS JOIN LATERAL commerce_access.dodo_scope() scope
  LEFT JOIN LATERAL (
    SELECT p.session_ref, true AS payment_exists
    FROM commerce_access.dodo_comparison_session(scope.environment,
      t.merchant_account_id, t.provider_transaction_ref) p
    WHERE t.kind IN ('reconcile_receipt', 'reconcile_observation')
  ) pin ON true
  WHERE pin.payment_exists IS NULL OR pin.session_ref IS NOT NULL
$$;
--> statement-breakpoint
CREATE FUNCTION commerce_access.record_dodo_evidence(
  merchant_account_id uuid, expected_publication_id uuid, evidence jsonb
) RETURNS TABLE (outcome text, event_id uuid, conflict_id uuid, observation_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  scope commerce_access.provider_verifier_logins;
  response record;
BEGIN
  IF (evidence->>'source' = 'reconciliation'
      AND evidence->>'lookup_kind' IN ('reconcile_receipt', 'reconcile_observation')) IS NOT TRUE THEN
    RETURN QUERY SELECT * FROM commerce_access.record_dodo_evidence_0017($1, $2, evidence);
    RETURN;
  END IF;

  IF current_setting('transaction_isolation') <> 'read committed' OR pg_current_xact_id_if_assigned() IS NOT NULL
    OR octet_length(evidence::text) > 4096 OR NOT commerce_access.dodo_text(evidence->'comparison_checkout_ref')
    OR (evidence->>'event_type' = 'payment.captured'
      AND evidence->'event_fields'->>'provider_checkout_ref' IS DISTINCT FROM evidence->>'comparison_checkout_ref') THEN
    RETURN QUERY SELECT 'invalid_request'::text, NULL::uuid, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;
  scope := commerce_access.dodo_scope();
  IF scope.login_name IS NULL THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;

  -- Keep the new session proof outside the existing identity and facts codec.
  -- The original writer still validates scope, publication, evidence identity
  -- and all existing authority locks. The fresh check after that call covers
  -- a capture that commits during its waits. Roll back any staged disposition.
  BEGIN
    SELECT * INTO STRICT response FROM commerce_access.record_dodo_evidence_0017(
      $1, $2, evidence - 'comparison_checkout_ref');
    IF response.outcome IN ('recorded', 'duplicate', 'evidence_only', 'conflict')
      AND commerce_access.dodo_comparison_session_matches(scope, $1, evidence) IS NOT TRUE THEN
      RAISE EXCEPTION 'Comparison checkout session disagrees with canonical payment' USING ERRCODE = 'RD002';
    END IF;
    RETURN QUERY SELECT response.outcome, response.event_id, response.conflict_id, response.observation_id;
  EXCEPTION WHEN SQLSTATE 'RD002' THEN
    RETURN QUERY SELECT 'binding_conflict'::text, NULL::uuid, NULL::uuid, NULL::uuid;
  END;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.read_dodo_invocation_target(text, uuid),
  commerce_access.record_dodo_evidence(uuid, uuid, jsonb) FROM PUBLIC, resume_commerce_runtime;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.read_dodo_invocation_target(text, uuid),
  commerce_access.record_dodo_evidence(uuid, uuid, jsonb) TO resume_provider_verifier;
