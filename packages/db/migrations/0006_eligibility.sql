DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'resume_eligibility_runtime') THEN
    CREATE ROLE resume_eligibility_runtime NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint
CREATE TABLE public.eligibility_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  account_id uuid NOT NULL,
  decision text NOT NULL,
  market text,
  evidence_class text,
  policy_version text,
  publication_id uuid,
  qualification_id text,
  statement_version text,
  origin text NOT NULL,
  request_id uuid,
  request_digest text,
  account_revision integer NOT NULL,
  prior_event_id uuid,
  occurred_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT eligibility_events_account_fk FOREIGN KEY (account_id)
    REFERENCES public.accounts(id) ON DELETE no action ON UPDATE no action,
  CONSTRAINT eligibility_events_publication_fk FOREIGN KEY (publication_id)
    REFERENCES public.config_publications(id) ON DELETE no action ON UPDATE no action,
  CONSTRAINT eligibility_events_decision_check CHECK (decision IN ('attested', 'revoked')),
  CONSTRAINT eligibility_events_origin_check CHECK (origin IN ('candidate', 'account-state')),
  CONSTRAINT eligibility_events_shape_check CHECK (
    (
      decision = 'attested'
      AND origin = 'candidate'
      AND market IS NOT NULL AND char_length(market) BETWEEN 2 AND 32
      AND market ~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'
      AND evidence_class = 'self-attestation'
      AND policy_version IS NOT NULL AND policy_version ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
      AND publication_id IS NOT NULL
      AND qualification_id IS NOT NULL AND qualification_id ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
      AND statement_version IS NOT NULL AND statement_version ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
      AND request_id IS NOT NULL
      AND request_digest IS NOT NULL AND request_digest ~ '^[0-9a-f]{64}$'
    ) OR (
      decision = 'revoked'
      AND origin = 'candidate'
      AND market IS NULL
      AND evidence_class IS NULL
      AND policy_version IS NULL
      AND publication_id IS NULL
      AND qualification_id IS NULL
      AND statement_version IS NULL
      AND request_id IS NOT NULL
      AND request_digest IS NOT NULL AND request_digest ~ '^[0-9a-f]{64}$'
    ) OR (
      decision = 'revoked'
      AND origin = 'account-state'
      AND market IS NULL
      AND evidence_class IS NULL
      AND policy_version IS NULL
      AND publication_id IS NULL
      AND qualification_id IS NULL
      AND statement_version IS NULL
      AND request_id IS NULL
      AND request_digest IS NULL
    )
  ),
  CONSTRAINT eligibility_events_account_revision_positive CHECK (account_revision > 0),
  CONSTRAINT eligibility_events_prior_shape CHECK ((account_revision = 1) = (prior_event_id IS NULL)),
  CONSTRAINT eligibility_events_revision_unique UNIQUE (account_id, account_revision),
  CONSTRAINT eligibility_events_chain_unique UNIQUE (account_id, id),
  CONSTRAINT eligibility_events_prior_fk FOREIGN KEY (account_id, prior_event_id)
    REFERENCES public.eligibility_events(account_id, id) ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX eligibility_events_request_unique
  ON public.eligibility_events USING btree (account_id, request_id)
  WHERE request_id IS NOT NULL;
--> statement-breakpoint
CREATE SCHEMA eligibility_access;
--> statement-breakpoint
REVOKE ALL ON SCHEMA eligibility_access FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA eligibility_access TO resume_eligibility_runtime;
--> statement-breakpoint
ALTER TABLE public.eligibility_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY eligibility_events_account ON public.eligibility_events FOR ALL TO resume_eligibility_runtime
  USING (account_id = nullif(current_setting('resume_studio.account_id', true), '')::uuid)
  WITH CHECK (account_id = nullif(current_setting('resume_studio.account_id', true), '')::uuid);
--> statement-breakpoint
REVOKE ALL ON TABLE public.eligibility_events FROM PUBLIC, resume_eligibility_runtime,
  resume_governance_runtime, resume_governance_bootstrap, resume_identity_runtime, resume_privacy_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE public.eligibility_events TO resume_eligibility_runtime;
--> statement-breakpoint
CREATE FUNCTION eligibility_access.scope_eligibility_account(
  bound_environment public.governance_environment,
  bound_issuer text,
  bound_subject text,
  lock_configuration boolean,
  exclusive_lock boolean
) RETURNS TABLE(outcome text, account_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  resolved_account uuid;
  resolved_identity uuid;
BEGIN
  -- Lock ordering: (#1 optional shared configuration) -> #2 account/identity share -> #3 per-account eligibility.
  -- Candidate revocation skips #1 so it commits without loading publication/qualification or blocking on publish.
  IF lock_configuration THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:configuration:' || bound_environment::text, 0));
  END IF;
  SELECT i.account_id INTO resolved_account
    FROM public.auth_identities i
    WHERE i.provider = 'clerk' AND i.issuer = bound_issuer AND i.subject = bound_subject;
  IF resolved_account IS NULL THEN
    RETURN QUERY SELECT 'setup_required'::text, NULL::uuid;
    RETURN;
  END IF;
  PERFORM a.id FROM public.accounts a
    WHERE a.id = resolved_account AND a.state = 'active' AND a.deleted_at IS NULL
    FOR SHARE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid;
    RETURN;
  END IF;
  SELECT i.id INTO resolved_identity
    FROM public.auth_identities i
    WHERE i.provider = 'clerk' AND i.issuer = bound_issuer AND i.subject = bound_subject
      AND i.account_id = resolved_account AND i.revoked_at IS NULL
    FOR SHARE;
  IF resolved_identity IS NULL THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid;
    RETURN;
  END IF;
  IF exclusive_lock THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('resume-studio:eligibility:' || resolved_account::text, 0));
  ELSE
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:eligibility:' || resolved_account::text, 0));
  END IF;
  PERFORM set_config('resume_studio.account_id', resolved_account::text, true);
  RETURN QUERY SELECT 'verified'::text, resolved_account;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION eligibility_access.scope_eligibility_account(
  public.governance_environment, text, text, boolean, boolean
) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION eligibility_access.scope_eligibility_account(
  public.governance_environment, text, text, boolean, boolean
) TO resume_eligibility_runtime;
--> statement-breakpoint
CREATE FUNCTION eligibility_access.active_eligibility_snapshot(
  bound_environment public.governance_environment,
  bound_deployment text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  active_record record;
  identity_qualification_id text;
  eligibility_qualification_ids text[];
  qualification_id text;
  qualification_evidence jsonb;
  identity_evidence jsonb;
  eligibility_evidences jsonb := '[]'::jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:configuration:' || bound_environment::text, 0));
  SELECT p.id AS publication_id, p.version AS publication_version,
         s.id AS settings_id, s.version AS settings_version, s.schema_version, s.settings,
         c.id AS catalog_id, c.version AS catalog_version
    INTO active_record
    FROM public.config_publications p
    INNER JOIN public.settings_versions s
      ON s.environment = p.environment AND s.id = p.settings_id
    INNER JOIN public.catalog_versions c
      ON c.environment = p.environment AND c.id = p.catalog_id
    INNER JOIN public.outbox_events o
      ON o.environment = p.environment AND o.aggregate_id = p.id AND o.event_kind = 'configuration.published'
    INNER JOIN public.active_config_publications a
      ON a.environment = p.environment AND a.publication_id = p.id
    WHERE p.environment = bound_environment
      AND p.version = (
        SELECT max(version) FROM public.config_publications WHERE environment = bound_environment
      )
      AND EXISTS (
        SELECT FROM public.config_bootstrap_approvals approval
        INNER JOIN public.config_publications initial
          ON initial.environment = approval.environment
          AND initial.audit_id = approval.consumed_audit_id AND initial.version = 1
        INNER JOIN public.operator_actions audit
          ON audit.environment = initial.environment AND audit.id = initial.audit_id
        INNER JOIN public.release_owner_designations designation
          ON designation.environment = approval.environment
        WHERE approval.environment = bound_environment AND approval.deployment_id = bound_deployment
          AND audit.action_kind = 'bootstrap'
          AND jsonb_array_length(audit.change_summary->'assignments') > 0
          AND NOT EXISTS (
            SELECT FROM jsonb_array_elements(audit.change_summary->'assignments') entry
            WHERE NOT EXISTS (
              SELECT FROM public.privileged_role_assignments assignment
              WHERE assignment.environment = approval.environment
                AND assignment.id = (entry->>'id')::uuid
                AND assignment.account_id = (entry->>'accountId')::uuid
                AND assignment.role_id = entry->>'roleId'
            )
          )
      );
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  identity_qualification_id := active_record.settings->'identity'->>'qualification';
  SELECT COALESCE(array_agg(DISTINCT m->>'qualification'), ARRAY[]::text[])
    INTO eligibility_qualification_ids
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(active_record.settings->'eligibility') = 'object'
            AND jsonb_typeof(active_record.settings->'eligibility'->'markets') = 'array'
           THEN active_record.settings->'eligibility'->'markets'
           ELSE '[]'::jsonb
      END
    ) m
    WHERE jsonb_typeof(m) = 'object' AND jsonb_typeof(m->'qualification') = 'string';
  identity_evidence := NULL;
  FOR qualification_id IN
    SELECT candidate FROM (
      SELECT identity_qualification_id AS candidate WHERE identity_qualification_id IS NOT NULL
      UNION
      SELECT unnest(eligibility_qualification_ids) AS candidate
    ) candidates
    WHERE candidate IS NOT NULL
    ORDER BY candidate
  LOOP
    SELECT q.evidence INTO qualification_evidence
      FROM public.identity_qualifications q
      WHERE q.environment = bound_environment AND q.deployment_id = bound_deployment
        AND q.id = qualification_id
      FOR SHARE;
    IF FOUND THEN
      IF qualification_id = identity_qualification_id THEN
        identity_evidence := qualification_evidence;
      END IF;
      IF qualification_id = ANY(eligibility_qualification_ids) THEN
        eligibility_evidences := eligibility_evidences || jsonb_build_array(qualification_evidence);
      END IF;
    END IF;
  END LOOP;
  RETURN jsonb_build_object(
    'snapshot', jsonb_build_object(
      'environment', bound_environment::text,
      'schemaVersion', active_record.schema_version,
      'policies', active_record.settings,
      'source', jsonb_build_object(
        'kind', 'published',
        'publication', jsonb_build_object('id', active_record.publication_id, 'version', active_record.publication_version),
        'settings', jsonb_build_object('id', active_record.settings_id, 'version', active_record.settings_version),
        'catalog', jsonb_build_object('id', active_record.catalog_id, 'version', active_record.catalog_version)
      )
    ),
    'identityQualification', identity_evidence,
    'eligibilityQualifications', eligibility_evidences
  );
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION eligibility_access.active_eligibility_snapshot(public.governance_environment, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION eligibility_access.active_eligibility_snapshot(public.governance_environment, text)
  TO resume_eligibility_runtime;
--> statement-breakpoint
CREATE FUNCTION eligibility_access.is_market_qualified(
  bound_environment public.governance_environment,
  market_entry jsonb,
  quals jsonb,
  now_ms bigint
) RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  expected_qual_id text;
  qual_record jsonb;
  qual_market jsonb;
  matched_market jsonb;
  seen_codes text[] := ARRAY[]::text[];
  statement_digest text;
BEGIN
  IF jsonb_typeof(quals) IS DISTINCT FROM 'array' THEN
    RETURN false;
  END IF;
  expected_qual_id := market_entry->>'qualification';
  SELECT elem INTO qual_record
    FROM jsonb_array_elements(quals) elem
    WHERE jsonb_typeof(elem) = 'object' AND elem->>'id' = expected_qual_id
    LIMIT 1;
  IF qual_record IS NULL THEN
    RETURN false;
  END IF;
  IF NOT (qual_record ?& ARRAY['kind', 'id', 'environment', 'evidenceClass', 'status', 'markets', 'source'])
    OR EXISTS (
      SELECT FROM jsonb_object_keys(qual_record) k
      WHERE k NOT IN ('kind', 'id', 'environment', 'evidenceClass', 'status', 'expiresAtMs', 'markets', 'source')
    )
    OR qual_record->>'kind' IS DISTINCT FROM 'market-adult-eligibility'
    OR qual_record->>'id' IS DISTINCT FROM expected_qual_id
    OR qual_record->>'environment' IS DISTINCT FROM bound_environment::text
    OR qual_record->>'evidenceClass' IS DISTINCT FROM 'self-attestation'
    OR qual_record->>'status' IS DISTINCT FROM 'current'
    OR qual_record->>'source' IS DISTINCT FROM 'local-publication'
    OR (qual_record ? 'expiresAtMs' AND (
      jsonb_typeof(qual_record->'expiresAtMs') IS DISTINCT FROM 'number'
      OR (qual_record->>'expiresAtMs') !~ '^[0-9]{1,20}$'
      OR (qual_record->>'expiresAtMs')::bigint <= now_ms
    ))
    OR jsonb_typeof(qual_record->'markets') IS DISTINCT FROM 'array'
    OR jsonb_array_length(qual_record->'markets') < 1
    OR jsonb_array_length(qual_record->'markets') > 64
  THEN
    RETURN false;
  END IF;
  matched_market := NULL;
  FOR qual_market IN SELECT value FROM jsonb_array_elements(qual_record->'markets')
  LOOP
    IF jsonb_typeof(qual_market) IS DISTINCT FROM 'object'
      OR NOT (qual_market ?& ARRAY['code', 'minimumAgeYears', 'statementVersion', 'statementDigest'])
      OR (SELECT count(*) FROM jsonb_object_keys(qual_market)) <> 4
      OR qual_market->>'code' IS NULL
      OR char_length(qual_market->>'code') NOT BETWEEN 2 AND 32
      OR (qual_market->>'code') !~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'
      OR (qual_market->>'code') = ANY(seen_codes)
      OR jsonb_typeof(qual_market->'minimumAgeYears') IS DISTINCT FROM 'number'
      OR (qual_market->>'minimumAgeYears') !~ '^[0-9]{1,3}$'
      OR (qual_market->>'minimumAgeYears')::integer < 18
      OR (qual_market->>'minimumAgeYears')::integer > 120
      OR qual_market->>'statementVersion' IS NULL
      OR (qual_market->>'statementVersion') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
      OR qual_market->>'statementDigest' IS NULL
      OR (qual_market->>'statementDigest') !~ '^[0-9a-f]{64}$'
    THEN
      RETURN false;
    END IF;
    seen_codes := array_append(seen_codes, qual_market->>'code');
    IF qual_market->>'code' = market_entry->>'code' THEN
      matched_market := qual_market;
    END IF;
  END LOOP;
  IF matched_market IS NULL THEN
    RETURN false;
  END IF;
  IF (matched_market->>'minimumAgeYears')::integer IS DISTINCT FROM (market_entry->>'minimumAgeYears')::integer
    OR matched_market->>'statementVersion' IS DISTINCT FROM (market_entry->'statement'->>'version')
  THEN
    RETURN false;
  END IF;
  statement_digest := encode(pg_catalog.sha256(convert_to(market_entry->'statement'->>'text', 'UTF8')), 'hex');
  RETURN matched_market->>'statementDigest' = statement_digest;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION eligibility_access.is_market_qualified(
  public.governance_environment, jsonb, jsonb, bigint
) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION eligibility_access.append_eligibility(
  bound_environment public.governance_environment,
  bound_deployment text,
  bound_issuer text,
  bound_subject text,
  requested_decision text,
  requested_market text,
  expected_policy_version text,
  expected_statement_version text,
  p_request_id uuid,
  p_request_digest text
) RETURNS TABLE(
  status text,
  event_id uuid,
  decision text,
  market text,
  evidence_class text,
  policy_version text,
  publication_id uuid,
  qualification_id text,
  statement_version text,
  account_revision integer,
  occurred_at timestamp with time zone
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  scope_outcome text;
  scoped_account uuid;
  existing public.eligibility_events%ROWTYPE;
  latest_id uuid;
  latest_revision integer;
  inserted public.eligibility_events%ROWTYPE;
  context_account text;
  active_payload jsonb;
  snapshot jsonb;
  identity_qualification jsonb;
  eligibility_section jsonb;
  eligibility_quals jsonb;
  market_elem jsonb;
  seen_markets text[] := ARRAY[]::text[];
  qualified_count integer := 0;
  target_market jsonb := NULL;
  target_qualified boolean := false;
  stmt_obj jsonb;
  stmt_text text;
  now_ms bigint;
  resolved_pub_id uuid;
  resolved_market text := NULL;
  resolved_policy_version text := NULL;
  resolved_qual_id text := NULL;
  resolved_stmt_version text := NULL;
BEGIN
  IF p_request_id IS NULL OR p_request_digest IS NULL OR p_request_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid eligibility request digest' USING ERRCODE = '23514';
  END IF;
  IF requested_decision NOT IN ('attested', 'revoked') THEN
    RAISE EXCEPTION 'Invalid eligibility decision' USING ERRCODE = '23514';
  END IF;
  IF requested_decision = 'revoked' AND (
    requested_market IS NOT NULL OR expected_policy_version IS NOT NULL OR expected_statement_version IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Revocation cannot carry attestation bindings' USING ERRCODE = '23514';
  END IF;

  SELECT s.outcome, s.account_id INTO scope_outcome, scoped_account
    FROM eligibility_access.scope_eligibility_account(
      bound_environment, bound_issuer, bound_subject, requested_decision = 'attested', true
    ) s;
  IF scope_outcome <> 'verified' OR scoped_account IS NULL THEN
    RETURN QUERY SELECT COALESCE(scope_outcome, 'access_denied'),
      NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::text, NULL::text, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  context_account := nullif(current_setting('resume_studio.account_id', true), '');
  IF context_account IS NULL OR context_account <> scoped_account::text THEN
    RETURN QUERY SELECT 'access_denied'::text,
      NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::text, NULL::text, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT e.* INTO existing FROM public.eligibility_events e
    WHERE e.account_id = scoped_account AND e.request_id = p_request_id
    FOR SHARE;
  IF FOUND THEN
    IF existing.request_digest = p_request_digest THEN
      RETURN QUERY SELECT 'replayed'::text, existing.id, existing.decision, existing.market,
        existing.evidence_class, existing.policy_version, existing.publication_id,
        existing.qualification_id, existing.statement_version, existing.account_revision, existing.occurred_at;
    ELSE
      RETURN QUERY SELECT 'idempotency_conflict'::text,
        NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text,
        NULL::uuid, NULL::text, NULL::text, NULL::integer, NULL::timestamptz;
    END IF;
    RETURN;
  END IF;

  IF requested_decision = 'attested' THEN
    IF bound_environment NOT IN ('test', 'development') THEN
      RETURN QUERY SELECT 'unavailable'::text,
        NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text,
        NULL::uuid, NULL::text, NULL::text, NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;
    active_payload := eligibility_access.active_eligibility_snapshot(bound_environment, bound_deployment);
    IF active_payload IS NULL THEN
      RETURN QUERY SELECT 'unavailable'::text,
        NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text,
        NULL::uuid, NULL::text, NULL::text, NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;
    snapshot := active_payload->'snapshot';
    identity_qualification := active_payload->'identityQualification';
    eligibility_quals := active_payload->'eligibilityQualifications';
    now_ms := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;

    IF jsonb_typeof(snapshot) IS DISTINCT FROM 'object'
      OR jsonb_typeof(snapshot->'policies') IS DISTINCT FROM 'object'
      OR snapshot->>'environment' IS DISTINCT FROM bound_environment::text
      OR snapshot->'schemaVersion' IS DISTINCT FROM '1'::jsonb
      OR jsonb_typeof(snapshot->'source') IS DISTINCT FROM 'object'
      OR snapshot->'source'->>'kind' IS DISTINCT FROM 'published'
      OR jsonb_typeof(snapshot->'source'->'publication') IS DISTINCT FROM 'object'
      OR (snapshot->'source'->'publication'->>'id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR jsonb_typeof(snapshot->'policies'->'identity') IS DISTINCT FROM 'object'
      OR snapshot->'policies'->'identity'->>'qualification' IS NULL
      OR jsonb_typeof(identity_qualification) IS DISTINCT FROM 'object'
      OR EXISTS (
        SELECT FROM jsonb_object_keys(identity_qualification) k
        WHERE k NOT IN ('kind', 'id', 'environment', 'issuer', 'providerMaxSessionAgeMs',
          'providerActivityQualified', 'providerTokenLifetimeMs', 'inviteOnly', 'status', 'expiresAtMs', 'source')
      )
      OR identity_qualification->>'kind' IS DISTINCT FROM 'identity-verification'
      OR identity_qualification->>'id' IS DISTINCT FROM snapshot->'policies'->'identity'->>'qualification'
      OR identity_qualification->>'environment' IS DISTINCT FROM bound_environment::text
      OR identity_qualification->>'status' IS DISTINCT FROM 'current'
      OR identity_qualification->>'source' IS DISTINCT FROM 'local-publication'
      OR (identity_qualification->'inviteOnly') IS DISTINCT FROM 'true'::jsonb
      OR (identity_qualification ? 'expiresAtMs' AND (
        jsonb_typeof(identity_qualification->'expiresAtMs') IS DISTINCT FROM 'number'
        OR (identity_qualification->>'expiresAtMs') !~ '^[0-9]{1,20}$'
        OR (identity_qualification->>'expiresAtMs')::bigint <= now_ms
      ))
    THEN
      RETURN QUERY SELECT 'unavailable'::text,
        NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text,
        NULL::uuid, NULL::text, NULL::text, NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;

    eligibility_section := snapshot->'policies'->'eligibility';
    IF jsonb_typeof(eligibility_section) IS DISTINCT FROM 'object'
      OR NOT (eligibility_section ?& ARRAY['schemaVersion', 'version', 'environment', 'evidenceClass', 'defaultDecision', 'markets'])
      OR (SELECT count(*) FROM jsonb_object_keys(eligibility_section)) <> 6
      OR eligibility_section->'schemaVersion' IS DISTINCT FROM '1'::jsonb
      OR eligibility_section->>'environment' IS DISTINCT FROM bound_environment::text
      OR eligibility_section->>'version' IS NULL
      OR (eligibility_section->>'version') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
      OR eligibility_section->>'evidenceClass' IS DISTINCT FROM 'self-attestation'
      OR eligibility_section->>'defaultDecision' IS DISTINCT FROM 'denied'
      OR jsonb_typeof(eligibility_section->'markets') IS DISTINCT FROM 'array'
      OR jsonb_array_length(eligibility_section->'markets') < 1
      OR jsonb_array_length(eligibility_section->'markets') > 64
    THEN
      RETURN QUERY SELECT 'unavailable'::text,
        NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text,
        NULL::uuid, NULL::text, NULL::text, NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;

    FOR market_elem IN SELECT value FROM jsonb_array_elements(eligibility_section->'markets')
    LOOP
      IF jsonb_typeof(market_elem) IS DISTINCT FROM 'object'
        OR NOT (market_elem ?& ARRAY['code', 'policyVersion', 'minimumAgeYears', 'statement', 'qualification'])
        OR (SELECT count(*) FROM jsonb_object_keys(market_elem)) <> 5
        OR market_elem->>'code' IS NULL
        OR char_length(market_elem->>'code') NOT BETWEEN 2 AND 32
        OR (market_elem->>'code') !~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'
        OR (market_elem->>'code') = ANY(seen_markets)
        OR market_elem->>'policyVersion' IS NULL
        OR (market_elem->>'policyVersion') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
        OR jsonb_typeof(market_elem->'minimumAgeYears') IS DISTINCT FROM 'number'
        OR (market_elem->>'minimumAgeYears') !~ '^[0-9]{1,3}$'
        OR (market_elem->>'minimumAgeYears')::integer < 18
        OR (market_elem->>'minimumAgeYears')::integer > 120
        OR market_elem->>'qualification' IS NULL
        OR (market_elem->>'qualification') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
      THEN
        RETURN QUERY SELECT 'unavailable'::text,
          NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text,
          NULL::uuid, NULL::text, NULL::text, NULL::integer, NULL::timestamptz;
        RETURN;
      END IF;
      stmt_obj := market_elem->'statement';
      IF jsonb_typeof(stmt_obj) IS DISTINCT FROM 'object'
        OR NOT (stmt_obj ?& ARRAY['version', 'text'])
        OR (SELECT count(*) FROM jsonb_object_keys(stmt_obj)) <> 2
        OR stmt_obj->>'version' IS NULL
        OR (stmt_obj->>'version') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
        OR jsonb_typeof(stmt_obj->'text') IS DISTINCT FROM 'string'
      THEN
        RETURN QUERY SELECT 'unavailable'::text,
          NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text,
          NULL::uuid, NULL::text, NULL::text, NULL::integer, NULL::timestamptz;
        RETURN;
      END IF;
      stmt_text := stmt_obj->>'text';
      IF btrim(stmt_text) = '' OR octet_length(stmt_text) > 8192
        OR stmt_text ~ '[<>]'
        OR stmt_text ~ E'[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]'
      THEN
        RETURN QUERY SELECT 'unavailable'::text,
          NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text,
          NULL::uuid, NULL::text, NULL::text, NULL::integer, NULL::timestamptz;
        RETURN;
      END IF;
      seen_markets := array_append(seen_markets, market_elem->>'code');
      IF eligibility_access.is_market_qualified(bound_environment, market_elem, eligibility_quals, now_ms) THEN
        qualified_count := qualified_count + 1;
        IF requested_market IS NOT NULL AND market_elem->>'code' = requested_market THEN
          target_market := market_elem;
          target_qualified := true;
        END IF;
      ELSIF requested_market IS NOT NULL AND market_elem->>'code' = requested_market THEN
        target_market := market_elem;
        target_qualified := false;
      END IF;
    END LOOP;

    IF qualified_count = 0 THEN
      RETURN QUERY SELECT 'unavailable'::text,
        NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text,
        NULL::uuid, NULL::text, NULL::text, NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;
    IF requested_market IS NULL OR target_market IS NULL OR NOT target_qualified THEN
      RETURN QUERY SELECT 'market_unavailable'::text,
        NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text,
        NULL::uuid, NULL::text, NULL::text, NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;
    IF expected_policy_version IS NULL
      OR expected_statement_version IS NULL
      OR (target_market->>'policyVersion') IS DISTINCT FROM expected_policy_version
      OR (target_market->'statement'->>'version') IS DISTINCT FROM expected_statement_version
    THEN
      RETURN QUERY SELECT 'stale_policy'::text,
        NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text,
        NULL::uuid, NULL::text, NULL::text, NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;

    resolved_pub_id := (snapshot->'source'->'publication'->>'id')::uuid;
    resolved_market := target_market->>'code';
    resolved_policy_version := target_market->>'policyVersion';
    resolved_qual_id := target_market->>'qualification';
    resolved_stmt_version := target_market->'statement'->>'version';
  END IF;

  SELECT e.id, e.account_revision INTO latest_id, latest_revision
    FROM public.eligibility_events e
    WHERE e.account_id = scoped_account
    ORDER BY e.account_revision DESC
    LIMIT 1;
  INSERT INTO public.eligibility_events (
    account_id, decision, market, evidence_class, policy_version, publication_id,
    qualification_id, statement_version, origin, request_id, request_digest,
    account_revision, prior_event_id
  ) VALUES (
    scoped_account, requested_decision,
    resolved_market,
    CASE WHEN requested_decision = 'attested' THEN 'self-attestation' ELSE NULL END,
    resolved_policy_version,
    resolved_pub_id,
    resolved_qual_id,
    resolved_stmt_version,
    'candidate',
    p_request_id, p_request_digest,
    COALESCE(latest_revision, 0) + 1, latest_id
  ) RETURNING * INTO inserted;
  RETURN QUERY SELECT 'recorded'::text, inserted.id, inserted.decision, inserted.market,
    inserted.evidence_class, inserted.policy_version, inserted.publication_id,
    inserted.qualification_id, inserted.statement_version, inserted.account_revision, inserted.occurred_at;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION eligibility_access.append_eligibility(
  public.governance_environment, text, text, text, text, text, text, text, uuid, text
) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION eligibility_access.append_eligibility(
  public.governance_environment, text, text, text, text, text, text, text, uuid, text
) TO resume_eligibility_runtime;
--> statement-breakpoint
CREATE FUNCTION eligibility_access.guard_eligibility_append()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  prior_id uuid;
  prior_revision integer;
BEGIN
  SELECT e.id, e.account_revision INTO prior_id, prior_revision
    FROM public.eligibility_events e
    WHERE e.account_id = NEW.account_id
    ORDER BY e.account_revision DESC
    LIMIT 1;
  IF prior_id IS NULL THEN
    IF NEW.account_revision <> 1 OR NEW.prior_event_id IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid initial eligibility event' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.account_revision <> prior_revision + 1 OR NEW.prior_event_id IS DISTINCT FROM prior_id THEN
    RAISE EXCEPTION 'Invalid eligibility revision chain' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION eligibility_access.guard_eligibility_append() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER eligibility_events_append
BEFORE INSERT ON public.eligibility_events
FOR EACH ROW EXECUTE FUNCTION eligibility_access.guard_eligibility_append();
--> statement-breakpoint
CREATE FUNCTION eligibility_access.reject_eligibility_mutation()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Eligibility events are append-only' USING ERRCODE = '42501';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION eligibility_access.reject_eligibility_mutation() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER eligibility_events_no_update_delete
BEFORE UPDATE OR DELETE ON public.eligibility_events
FOR EACH ROW EXECUTE FUNCTION eligibility_access.reject_eligibility_mutation();
--> statement-breakpoint
CREATE TRIGGER eligibility_events_no_truncate
BEFORE TRUNCATE ON public.eligibility_events
FOR EACH STATEMENT EXECUTE FUNCTION eligibility_access.reject_eligibility_mutation();
--> statement-breakpoint
CREATE FUNCTION eligibility_access.append_account_state_revocation(target_account uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  latest_id uuid;
  latest_revision integer;
BEGIN
  IF target_account IS NULL THEN
    RETURN;
  END IF;
  -- Follows #2 (accounts / auth_identities lock) -> #3 (eligibility exclusive lock); never takes #1.
  PERFORM pg_advisory_xact_lock(hashtextextended('resume-studio:eligibility:' || target_account::text, 0));
  SELECT e.id, e.account_revision INTO latest_id, latest_revision
    FROM public.eligibility_events e
    WHERE e.account_id = target_account
    ORDER BY e.account_revision DESC
    LIMIT 1;
  INSERT INTO public.eligibility_events (
    account_id, decision, market, evidence_class, policy_version, publication_id,
    qualification_id, statement_version, origin, request_id, request_digest,
    account_revision, prior_event_id
  ) VALUES (
    target_account, 'revoked', NULL, NULL, NULL, NULL,
    NULL, NULL, 'account-state', NULL, NULL,
    COALESCE(latest_revision, 0) + 1, latest_id
  );
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION eligibility_access.append_account_state_revocation(uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION eligibility_access.invalidate_on_account_state()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.state = 'active' AND OLD.deleted_at IS NULL
    AND (NEW.state <> 'active' OR NEW.deleted_at IS NOT NULL) THEN
    PERFORM eligibility_access.append_account_state_revocation(NEW.id);
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION eligibility_access.invalidate_on_account_state() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER eligibility_account_state_revoke
AFTER UPDATE OF state, deleted_at ON public.accounts
FOR EACH ROW EXECUTE FUNCTION eligibility_access.invalidate_on_account_state();
--> statement-breakpoint
CREATE FUNCTION eligibility_access.invalidate_on_identity_revocation()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
    PERFORM eligibility_access.append_account_state_revocation(NEW.account_id);
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION eligibility_access.invalidate_on_identity_revocation() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER eligibility_identity_revocation_revoke
AFTER UPDATE OF revoked_at ON public.auth_identities
FOR EACH ROW EXECUTE FUNCTION eligibility_access.invalidate_on_identity_revocation();
--> statement-breakpoint
CREATE FUNCTION eligibility_access.guard_eligibility_qualification_monotonicity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF jsonb_typeof(OLD.evidence) = 'object' AND OLD.evidence->>'kind' = 'market-adult-eligibility' THEN
    IF jsonb_typeof(NEW.evidence) IS DISTINCT FROM 'object'
      OR NEW.evidence->>'kind' IS DISTINCT FROM 'market-adult-eligibility'
      OR NEW.evidence->>'id' IS DISTINCT FROM OLD.evidence->>'id'
      OR NEW.evidence->>'environment' IS DISTINCT FROM OLD.evidence->>'environment'
      OR NEW.evidence->>'evidenceClass' IS DISTINCT FROM OLD.evidence->>'evidenceClass'
      OR (NEW.evidence->'markets') IS DISTINCT FROM (OLD.evidence->'markets')
      OR (OLD.evidence ? 'expiresAtMs' AND (
        NOT (NEW.evidence ? 'expiresAtMs')
        OR (NEW.evidence->'expiresAtMs') IS DISTINCT FROM (OLD.evidence->'expiresAtMs')
      ))
      OR (OLD.evidence->>'status' IN ('revoked', 'superseded') AND NEW.evidence->>'status' = 'current')
      OR (OLD.evidence->>'status' NOT IN ('current', 'revoked', 'superseded'))
      OR (NEW.evidence->>'status' NOT IN ('current', 'revoked', 'superseded'))
    THEN
      RAISE EXCEPTION 'Eligibility qualification transitions are monotonic and immutable' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION eligibility_access.guard_eligibility_qualification_monotonicity() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER eligibility_qualification_monotonic
BEFORE UPDATE ON public.identity_qualifications
FOR EACH ROW EXECUTE FUNCTION eligibility_access.guard_eligibility_qualification_monotonicity();