CREATE OR REPLACE FUNCTION commerce_access.claim_billing_outbox(bound_environment public.governance_environment, batch_limit integer)
RETURNS TABLE (webhook_event_id uuid, attempt integer, lease_until timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  candidates uuid[];
BEGIN
  IF NOT commerce_access.billing_local(bound_environment) OR (batch_limit BETWEEN 1 AND 100) IS NOT TRUE THEN RETURN; END IF;

  -- The joined receipt in the lock-selection snapshot can predate a deferral
  -- that released this queue row. Re-read it in a separate statement under
  -- the queue lock. Deferral cannot commit while another transaction holds it.
  SELECT ARRAY(
    SELECT queue.webhook_event_id FROM public.billing_outbox_events queue
    JOIN public.webhook_events event ON event.id = queue.webhook_event_id
    JOIN public.payment_merchant_accounts merchant ON merchant.id = event.merchant_account_id
    WHERE merchant.environment = bound_environment AND queue.attempts = 10
      AND NOT (event.event_type = 'dispute.won' AND event.processing_state = 'received'
        AND event.last_error_code IS NOT DISTINCT FROM 'authority_unavailable')
      AND (queue.state = 'pending' OR (queue.state = 'leased' AND queue.lease_until <= clock_timestamp()))
    ORDER BY queue.available_at, queue.created_at, queue.webhook_event_id
    LIMIT batch_limit FOR UPDATE OF queue SKIP LOCKED
  ) INTO candidates;

  UPDATE public.billing_outbox_events queue
    SET state = 'dead', lease_until = NULL, failure_code = 'delivery_failed', claim_txid = NULL
  FROM public.webhook_events event
  WHERE queue.webhook_event_id = ANY(candidates) AND event.id = queue.webhook_event_id
    AND NOT (event.event_type = 'dispute.won' AND event.processing_state = 'received'
      AND event.last_error_code IS NOT DISTINCT FROM 'authority_unavailable');

  SELECT ARRAY(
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
  ) INTO candidates;

  RETURN QUERY WITH claimed AS (
    UPDATE public.billing_outbox_events queue SET state = 'leased', attempts = queue.attempts + 1,
      lease_until = clock_timestamp() + interval '30 seconds', failure_code = NULL,
      claim_txid = txid_current()
    FROM public.webhook_events event
    WHERE queue.webhook_event_id = ANY(candidates) AND event.id = queue.webhook_event_id
      AND NOT (event.event_type = 'dispute.won' AND event.processing_state = 'received'
        AND event.last_error_code IS NOT DISTINCT FROM 'authority_unavailable')
    RETURNING queue.*
  )
  SELECT claimed.webhook_event_id, claimed.attempts, claimed.lease_until
    FROM claimed ORDER BY claimed.available_at, claimed.created_at, claimed.webhook_event_id;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_access.billing_apply_provider_state(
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
      PERFORM commerce_access.billing_assert_live_lease(queue, $9);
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
    PERFORM commerce_access.billing_assert_live_lease(queue, $9);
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
