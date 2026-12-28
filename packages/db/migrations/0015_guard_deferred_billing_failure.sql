CREATE OR REPLACE FUNCTION commerce_access.fail_billing_outbox(
  bound_environment public.governance_environment, webhook_event_id uuid, attempt integer
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  queue public.billing_outbox_events;
  backoff_minutes constant integer[] := array[1,2,4,8,16,32,60,60,60];
BEGIN
  queue := commerce_access.billing_lock_queue($1, $2);
  IF NOT commerce_access.billing_live_lease(queue, $3) THEN RETURN 'lost'; END IF;
  -- The queue lock serializes this check with the receipt/lease deferral transaction.
  IF EXISTS (
    SELECT 1 FROM public.webhook_events event
    WHERE event.id = queue.webhook_event_id AND event.event_type = 'dispute.won'
      AND event.processing_state = 'received' AND event.last_error_code = 'authority_unavailable'
  ) THEN RETURN 'lost'; END IF;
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
