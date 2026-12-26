-- Keep the original read ABI and grants. This read-only function uses the
-- enclosing SELECT snapshot when composed with the pending-checkout projection.
ALTER FUNCTION commerce_access.effective_pass(public.governance_environment, text, text, text, uuid) STABLE;
--> statement-breakpoint
CREATE FUNCTION commerce_access.read_pass_status(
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
  purchased_terms jsonb,
  pending_checkout boolean
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  WITH coverage AS MATERIALIZED (
    SELECT * FROM commerce_access.effective_pass($1, $2, $3, $4, $5)
  ), combined AS (
    SELECT coverage.*, pending.present, pending.foreign_environment
    FROM coverage
    CROSS JOIN LATERAL (
      SELECT count(*) > 0 AS present,
        coalesce(bool_or(cv.environment IS DISTINCT FROM $1), false) AS foreign_environment
      FROM public.checkouts c
      JOIN public.catalog_prices cp ON cp.id = c.catalog_price_id
      JOIN public.catalog_versions cv ON cv.id = cp.catalog_version_id
      WHERE coverage.outcome IN ('effective', 'no_effective_pass')
        AND c.account_id = $5 AND c.state = 'pending'
      -- Quote expiry does not resolve a checkout. Only its durable state can do that.
    ) pending
  )
  SELECT CASE WHEN foreign_environment THEN 'access_denied' ELSE outcome END,
    CASE WHEN NOT foreign_environment THEN account_id END,
    CASE WHEN NOT foreign_environment THEN grant_id END,
    CASE WHEN NOT foreign_environment THEN starts_at END,
    CASE WHEN NOT foreign_environment THEN ends_at END,
    CASE WHEN NOT foreign_environment THEN purchased_terms END,
    CASE WHEN NOT foreign_environment AND outcome IN ('effective', 'no_effective_pass') THEN present END
  FROM combined
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.read_pass_status(public.governance_environment, text, text, text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.read_pass_status(public.governance_environment, text, text, text, uuid)
  TO resume_commerce_runtime;
