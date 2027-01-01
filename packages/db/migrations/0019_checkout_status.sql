-- Topic 12.3 §3.6 / §6 (checkpoint 12.3.1): the staged read-only status checkpoint.
-- 0019 owns the status reader, its ACL, and the status polling candidate and
-- projection guards. Both 0020-only policy keys (commerce.checkout and
-- commerce.checkoutExpirySweep) stay rejected by explicit key presence on every
-- protected publication, rollback and policy-change path, including JSON null
-- values, regardless of draft-layer checks. No checkout admission, dispatch,
-- scheduler or verifier capability is introduced here.

-- Exact-integral validation of the optional commerce.checkoutStatusPolling slice
-- (Topic 12.3 §3.6 with the §3.4 numeric contract): jsonb numbers keep their exact
-- numeric value, so truncation equality on PostgreSQL numeric accepts integral
-- decimal and exponent spellings (1000.0, 2e1, 30000.000) and rejects fractional
-- and near-integer tokens (1000.5, 29999.999999999999999999) without any lossy
-- conversion. A missing slice at the parent level is valid; a present JSON null
-- is not. Cross-field checks require initial <= max delay and initial <= duration.
CREATE FUNCTION commerce_access.checkout_status_polling_valid(policy jsonb)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  slice jsonb;
  initial numeric;
  max_delay numeric;
  max_duration numeric;
BEGIN
  IF jsonb_typeof(policy) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF NOT (policy ? 'checkoutStatusPolling') THEN RETURN true; END IF;
  slice := policy->'checkoutStatusPolling';
  IF jsonb_typeof(slice) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(slice)) <> 3 THEN RETURN false; END IF;
  -- Every field must be a JSON number before any numeric cast runs, so a
  -- non-numeric value (string, boolean, null, array, object) is a typed failure
  -- rather than a cast error.
  IF jsonb_typeof(slice->'initialMs') IS DISTINCT FROM 'number'
    OR jsonb_typeof(slice->'maxDelayMs') IS DISTINCT FROM 'number'
    OR jsonb_typeof(slice->'maxDurationMs') IS DISTINCT FROM 'number' THEN RETURN false; END IF;
  initial := (slice->>'initialMs')::numeric;
  max_delay := (slice->>'maxDelayMs')::numeric;
  max_duration := (slice->>'maxDurationMs')::numeric;
  RETURN trunc(initial) = initial AND trunc(max_delay) = max_delay AND trunc(max_duration) = max_duration
    AND initial BETWEEN 1000 AND 30000
    AND max_delay BETWEEN 1000 AND 30000
    AND max_duration BETWEEN 1000 AND 300000
    AND initial <= max_delay
    AND initial <= max_duration;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.checkout_status_polling_valid(jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION governance_access.check_candidate_routes(
  env public.governance_environment, deployment text, settings jsonb
) RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE route jsonb;
DECLARE evidence jsonb;
BEGIN
  -- Topic 12.3 §3.6 (0019 staged-key rejection): before 0020 the presence of either
  -- reserved commerce key - any value including JSON null - is a typed validation
  -- failure on this protected path, and the optional checkoutStatusPolling slice
  -- must satisfy the exact-integral shape. This single guard covers publication and
  -- rollback with a commerce change, the unconditional retained-commerce validation
  -- through governance_access.check_publication_sections, and the protected
  -- governance.policy.change path on retained commerce.
  IF settings ? 'commerce' THEN
    IF (settings->'commerce') ? 'checkout' OR (settings->'commerce') ? 'checkoutExpirySweep' THEN
      RAISE EXCEPTION 'Deferred checkout policy keys are unavailable' USING ERRCODE = '55000';
    END IF;
    IF NOT commerce_access.checkout_status_polling_valid(settings->'commerce') THEN
      RAISE EXCEPTION 'Checkout status polling policy unavailable' USING ERRCODE = '55000';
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
-- P1-2 (checkpoint #255 independent review): the exact half-open S5' coverage predicate,
-- extracted so ONE authoritative read instant is structurally shared by both window
-- comparisons (the closed start and the open end can never observe different clocks).
-- SECURITY DEFINER with no EXECUTE grant keeps the restricted read-only surface: no
-- role invokes this helper directly; only the definer reader calls it with its single
-- captured clock_timestamp(). The half-open interval and the read-only contract are
-- unchanged.
CREATE FUNCTION commerce_access.checkout_pass_covered_at(
  bound_environment public.governance_environment,
  bound_account uuid,
  bound_checkout_id uuid,
  read_at timestamptz
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.access_grants g
    INNER JOIN public.payments p2 ON p2.id = g.payment_id AND p2.account_id = g.account_id
    INNER JOIN public.checkouts c2 ON c2.id = p2.checkout_id AND c2.account_id = g.account_id
    INNER JOIN public.catalog_prices cp2 ON cp2.id = c2.catalog_price_id
    INNER JOIN public.catalog_versions cv2 ON cv2.id = cp2.catalog_version_id
    WHERE g.account_id = bound_account AND g.state = 'granted'
      AND g.starts_at <= read_at AND read_at < g.ends_at
      AND c2.id = bound_checkout_id AND cv2.environment = bound_environment
  )
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.checkout_pass_covered_at(public.governance_environment, uuid, uuid, timestamptz)
  FROM PUBLIC;
--> statement-breakpoint
-- Ownership-bound read-only checkout status (Topic 12.3 §6). The reader follows the
-- restricted effective_pass discipline: resolve the verified claim pair to an
-- unrevoked identity on a live account, require equality with the requested account
-- and verify the consumed deployment approval; a foreign unresolved checkout denies
-- with the same zero-field access_denied as read_pass_status. The selected checkout
-- binds through catalog_prices -> catalog_versions.environment including historical
-- rows, terminal rows only from the bound environment, and an account whose records
-- exist only in another environment receives the same zero-field denial. The stable
-- definer read takes no row locks and performs no writes.
CREATE FUNCTION commerce_access.read_checkout_status(
  bound_environment public.governance_environment,
  bound_deployment text,
  bound_issuer text,
  bound_subject text,
  requested_account_id uuid
) RETURNS TABLE (
  outcome text,
  selection text,
  checkout_state text,
  dispatch_state text,
  payment_status text,
  expires_at timestamptz,
  purchased_terms jsonb,
  pending_checkout boolean,
  effective_pass_for_selected boolean,
  polling_initial_ms integer,
  polling_max_delay_ms integer,
  polling_max_duration_ms integer
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  resolved_account uuid;
  selected record;
  pending_flag boolean;
  effective_pass_flag boolean;
  read_at timestamptz;
  poll_initial integer;
  poll_max_delay integer;
  poll_max_duration integer;
BEGIN
  IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development')
    OR bound_deployment IS NULL OR btrim(bound_deployment) = ''
    OR bound_issuer IS NULL OR btrim(bound_issuer) = ''
    OR bound_subject IS NULL OR btrim(bound_subject) = ''
    OR requested_account_id IS NULL THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::timestamptz, NULL::jsonb, NULL::boolean, NULL::boolean, NULL::integer, NULL::integer, NULL::integer;
    RETURN;
  END IF;

  SELECT a.id INTO resolved_account
    FROM public.auth_identities i
    INNER JOIN public.accounts a ON a.id = i.account_id AND a.state = 'active' AND a.deleted_at IS NULL
    WHERE i.provider = 'clerk' AND i.issuer = bound_issuer AND i.subject = bound_subject
      AND i.revoked_at IS NULL;
  IF resolved_account IS NULL
    OR resolved_account IS DISTINCT FROM requested_account_id
    OR NOT commerce_access.is_authorized_deployment(bound_environment, bound_deployment) THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::timestamptz, NULL::jsonb, NULL::boolean, NULL::boolean, NULL::integer, NULL::integer, NULL::integer;
    RETURN;
  END IF;

  -- A foreign unresolved checkout denies exactly as read_pass_status does (§6 Reader).
  IF EXISTS (
    SELECT 1 FROM public.checkouts c
    INNER JOIN public.catalog_prices cp ON cp.id = c.catalog_price_id
    INNER JOIN public.catalog_versions cv ON cv.id = cp.catalog_version_id
    WHERE c.account_id = resolved_account AND c.state = 'pending'
      AND cv.environment IS DISTINCT FROM bound_environment
  ) THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::timestamptz, NULL::jsonb, NULL::boolean, NULL::boolean, NULL::integer, NULL::integer, NULL::integer;
    RETURN;
  END IF;

  -- Prefer the unresolved checkout, including after expiry; admission keeps at most
  -- one pending checkout per account, and the descending order keeps selection
  -- deterministic under any historical data.
  SELECT c.id, c.state AS checkout_state, d.dispatch_state, p.status AS payment_status,
      c.expires_at, cp.purchased_terms
    INTO selected
    FROM public.checkouts c
    INNER JOIN public.catalog_prices cp ON cp.id = c.catalog_price_id
    INNER JOIN public.catalog_versions cv ON cv.id = cp.catalog_version_id
    LEFT JOIN public.checkout_dispatch_state d ON d.checkout_id = c.id
    LEFT JOIN public.payments p ON p.checkout_id = c.id
    WHERE c.account_id = resolved_account AND c.state = 'pending' AND cv.environment = bound_environment
    ORDER BY c.updated_at DESC, c.id DESC
    LIMIT 1;

  -- Otherwise the latest authorized terminal checkout by (updated_at, id) DESC, bound
  -- environment only (§6 Selection).
  IF selected.id IS NULL THEN
    SELECT c.id, c.state AS checkout_state, d.dispatch_state, p.status AS payment_status,
        c.expires_at, cp.purchased_terms
      INTO selected
      FROM public.checkouts c
      INNER JOIN public.catalog_prices cp ON cp.id = c.catalog_price_id
      INNER JOIN public.catalog_versions cv ON cv.id = cp.catalog_version_id
      LEFT JOIN public.checkout_dispatch_state d ON d.checkout_id = c.id
      LEFT JOIN public.payments p ON p.checkout_id = c.id
      WHERE c.account_id = resolved_account AND c.state IN ('resolved', 'unfulfilled')
        AND cv.environment = bound_environment
      ORDER BY c.updated_at DESC, c.id DESC
      LIMIT 1;
  END IF;

  IF selected.id IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.checkouts c
      INNER JOIN public.catalog_prices cp ON cp.id = c.catalog_price_id
      INNER JOIN public.catalog_versions cv ON cv.id = cp.catalog_version_id
      WHERE c.account_id = resolved_account
    ) THEN
      -- Terminal records exist but none in the bound environment: the same
      -- zero-field access_denied (§6 Reader).
      RETURN QUERY SELECT 'access_denied'::text, NULL::text, NULL::text, NULL::text, NULL::text,
        NULL::timestamptz, NULL::jsonb, NULL::boolean, NULL::boolean, NULL::integer, NULL::integer, NULL::integer;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'no_checkout'::text, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::timestamptz, NULL::jsonb, NULL::boolean, NULL::boolean, NULL::integer, NULL::integer, NULL::integer;
    RETURN;
  END IF;

  pending_flag := EXISTS (
    SELECT 1 FROM public.checkouts c WHERE c.account_id = resolved_account AND c.state = 'pending'
  );

  -- Required boolean on a selected summary: the covering grant's payment/checkout chain
  -- must belong to the exact selected checkout and account and cover the read instant
  -- (§6 Entitlement). P1-2: ONE authoritative clock_timestamp() is captured for the
  -- whole S5' coverage evaluation and reused for both the closed start and the open
  -- end of every grant window, so the two comparisons can never observe different
  -- instants (transaction- or statement-start timestamps are deliberately NOT used).
  -- Missing, expired, revoked, unbound or unrelated evidence is false, and no grant,
  -- payment, checkout or provider identifier is returned for this check.
  read_at := clock_timestamp();
  effective_pass_flag := commerce_access.checkout_pass_covered_at(
    bound_environment, resolved_account, selected.id, read_at);

  -- Optional validated polling projection (§3.6): the status API projects only the
  -- three values, only for a live pending checkout, and only when the active
  -- publication carries a valid slice. Absent, invalid or stale policy omits the
  -- projection and stops automatic polling without impairing the manual read.
  IF selected.checkout_state = 'pending' AND selected.expires_at > read_at THEN
    -- The validator admits exact integers even when JSONB retains fractional
    -- zeroes. Convert through numeric after validation so those values project.
    SELECT (s.settings->'commerce'->'checkoutStatusPolling'->>'initialMs')::numeric::int,
        (s.settings->'commerce'->'checkoutStatusPolling'->>'maxDelayMs')::numeric::int,
        (s.settings->'commerce'->'checkoutStatusPolling'->>'maxDurationMs')::numeric::int
      INTO poll_initial, poll_max_delay, poll_max_duration
      FROM public.active_config_publications acp
      INNER JOIN public.config_publications pub ON pub.environment = acp.environment AND pub.id = acp.publication_id
      INNER JOIN public.settings_versions s ON s.environment = pub.environment AND s.id = pub.settings_id
      WHERE acp.environment = read_checkout_status.bound_environment
        AND s.settings ? 'commerce'
        AND commerce_access.checkout_status_polling_valid(s.settings->'commerce');
  END IF;

  RETURN QUERY SELECT 'selected'::text,
    CASE WHEN selected.checkout_state = 'pending' THEN 'unresolved' ELSE 'latest_closed' END,
    selected.checkout_state,
    selected.dispatch_state,
    selected.payment_status,
    selected.expires_at,
    selected.purchased_terms,
    pending_flag,
    effective_pass_flag,
    poll_initial,
    poll_max_delay,
    poll_max_duration;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_access.read_checkout_status(public.governance_environment, text, text, text, uuid)
  FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_access.read_checkout_status(public.governance_environment, text, text, text, uuid)
  TO resume_commerce_runtime;
