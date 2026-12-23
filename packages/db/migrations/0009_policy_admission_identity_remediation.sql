DROP FUNCTION policy_access.verify_purchase_admission(
  public.governance_environment, text, text, text, text, text
);
--> statement-breakpoint
DROP FUNCTION policy_access.append_acceptance(
  public.governance_environment, text, text, text, text, text, text, text, text, uuid, text
);
--> statement-breakpoint
DROP FUNCTION policy_access.is_identity_qualified(
  public.governance_environment, jsonb, jsonb, bigint
);
--> statement-breakpoint
DROP FUNCTION eligibility_access.append_eligibility(
  public.governance_environment, text, text, text, text, text, text, text, uuid, text
);
--> statement-breakpoint
DROP FUNCTION privacy_access.append_consent(
  public.governance_environment, text, text, text, text, text, text, uuid, text
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION policy_access.scope_allows(
  scope jsonb,
  all_kind text,
  array_field text,
  requested_value text
) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN requested_value IS NULL OR all_kind IS NULL OR array_field IS NULL
      OR scope IS NULL OR jsonb_typeof(scope) IS DISTINCT FROM 'object' THEN false
    WHEN scope->>'kind' IS NOT DISTINCT FROM all_kind THEN true
    WHEN scope->>'kind' IS NOT DISTINCT FROM 'explicit'
      AND jsonb_typeof(scope->array_field) IS NOT DISTINCT FROM 'array' THEN
      EXISTS (SELECT 1 FROM jsonb_array_elements_text(scope->array_field) elem WHERE elem = requested_value)
    ELSE false
  END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION policy_access.scope_allows(jsonb, text, text, text) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION policy_access.scope_policy_account(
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
  IF bound_environment IS NULL
    OR bound_issuer IS NULL OR btrim(bound_issuer) = ''
    OR bound_subject IS NULL OR btrim(bound_subject) = ''
  THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid;
    RETURN;
  END IF;
  -- Lock ordering: (#1 optional shared configuration) -> #2 account/identity share -> #5 per-account policy.
  IF lock_configuration IS TRUE THEN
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
  IF exclusive_lock IS TRUE THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('resume-studio:policy:' || resolved_account::text, 0));
  ELSE
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:policy:' || resolved_account::text, 0));
  END IF;
  PERFORM set_config('resume_studio.account_id', resolved_account::text, true);
  RETURN QUERY SELECT 'verified'::text, resolved_account;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION policy_access.scope_policy_account(
  public.governance_environment, text, text, boolean, boolean
) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION policy_access.scope_policy_account(
  public.governance_environment, text, text, boolean, boolean
) TO resume_policy_runtime;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION eligibility_access.scope_eligibility_account(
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
  IF bound_environment IS NULL
    OR bound_issuer IS NULL OR btrim(bound_issuer) = ''
    OR bound_subject IS NULL OR btrim(bound_subject) = ''
  THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid;
    RETURN;
  END IF;
  -- Lock ordering: (#1 optional shared configuration) -> #2 account/identity share -> #3 per-account eligibility.
  -- Candidate revocation skips #1 so it commits without loading publication/qualification or blocking on publish.
  IF lock_configuration IS TRUE THEN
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
  IF exclusive_lock IS TRUE THEN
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
CREATE OR REPLACE FUNCTION privacy_access.scope_consent_account(
  bound_environment public.governance_environment,
  bound_issuer text,
  bound_subject text,
  exclusive_lock boolean
) RETURNS TABLE(outcome text, account_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  resolved_account uuid;
  resolved_identity uuid;
BEGIN
  IF bound_environment IS NULL
    OR bound_issuer IS NULL OR btrim(bound_issuer) = ''
    OR bound_subject IS NULL OR btrim(bound_subject) = ''
  THEN
    RETURN QUERY SELECT 'access_denied'::text, NULL::uuid;
    RETURN;
  END IF;
  -- Shared configuration lock precedes account, identity and per-account consent locks.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:configuration:' || bound_environment::text, 0));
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
  IF exclusive_lock IS TRUE THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('resume-studio:privacy:consent:' || resolved_account::text, 0));
  ELSE
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:privacy:consent:' || resolved_account::text, 0));
  END IF;
  PERFORM set_config('resume_studio.account_id', resolved_account::text, true);
  RETURN QUERY SELECT 'verified'::text, resolved_account;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION privacy_access.scope_consent_account(
  public.governance_environment, text, text, boolean
) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION privacy_access.scope_consent_account(
  public.governance_environment, text, text, boolean
) TO resume_privacy_runtime;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION policy_access.active_legal_snapshot(
  bound_environment public.governance_environment,
  bound_deployment text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  active_record record;
  bundle_record public.policy_bundle_snapshots%ROWTYPE;
  has_bundle boolean := false;
  identity_qualification_id text;
  legal_qualification_id text;
  qualification_id text;
  qualification_evidence jsonb;
  identity_evidence jsonb := NULL;
  legal_evidence jsonb := NULL;
BEGIN
  IF bound_environment IS NULL OR bound_deployment IS NULL OR btrim(bound_deployment) = '' THEN
    RETURN NULL;
  END IF;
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

  SELECT * INTO bundle_record
    FROM public.policy_bundle_snapshots b
    WHERE b.publication_id = active_record.publication_id AND b.environment = bound_environment;
  has_bundle := FOUND;

  identity_qualification_id := CASE
    WHEN jsonb_typeof(active_record.settings->'identity') = 'object'
      AND jsonb_typeof(active_record.settings->'identity'->'qualification') = 'string'
    THEN active_record.settings->'identity'->>'qualification'
    ELSE NULL
  END;
  legal_qualification_id := CASE
    WHEN jsonb_typeof(active_record.settings->'legal') = 'object'
      AND jsonb_typeof(active_record.settings->'legal'->'qualification') = 'string'
    THEN active_record.settings->'legal'->>'qualification'
    ELSE NULL
  END;

  FOR qualification_id IN
    SELECT candidate FROM (
      SELECT identity_qualification_id AS candidate WHERE identity_qualification_id IS NOT NULL
      UNION
      SELECT legal_qualification_id AS candidate WHERE legal_qualification_id IS NOT NULL
    ) candidates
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
      IF qualification_id = legal_qualification_id THEN
        legal_evidence := qualification_evidence;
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
    'legalQualification', legal_evidence,
    'bundleSnapshot', CASE WHEN has_bundle THEN jsonb_build_object(
      'publicationId', bundle_record.publication_id,
      'environment', bundle_record.environment::text,
      'catalogId', bundle_record.catalog_id,
      'sectionVersion', bundle_record.section_version,
      'contractualVersion', bundle_record.contractual_version,
      'materialVersion', bundle_record.material_version,
      'bundleDigestSha256', bundle_record.bundle_digest_sha256,
      'noticeVersion', bundle_record.notice_version,
      'noticeDigestSha256', bundle_record.notice_digest_sha256,
      'legalPolicy', bundle_record.legal_policy
    ) ELSE NULL END
  );
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION policy_access.active_legal_snapshot(public.governance_environment, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION policy_access.active_legal_snapshot(public.governance_environment, text)
  TO resume_policy_runtime;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION eligibility_access.active_eligibility_snapshot(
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
  IF bound_environment IS NULL OR bound_deployment IS NULL OR btrim(bound_deployment) = '' THEN
    RETURN NULL;
  END IF;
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
  identity_qualification_id := CASE
    WHEN jsonb_typeof(active_record.settings->'identity') = 'object'
      AND jsonb_typeof(active_record.settings->'identity'->'qualification') = 'string'
    THEN active_record.settings->'identity'->>'qualification'
    ELSE NULL
  END;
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
CREATE OR REPLACE FUNCTION privacy_access.active_privacy_snapshot(
  bound_environment public.governance_environment,
  bound_deployment text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  active_record record;
  identity_qualification_id text;
  qualification_id text;
  qualification_evidence jsonb;
  identity_evidence jsonb;
  privacy_evidence jsonb;
BEGIN
  IF bound_environment IS NULL OR bound_deployment IS NULL OR btrim(bound_deployment) = '' THEN
    RETURN NULL;
  END IF;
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
  identity_qualification_id := CASE
    WHEN jsonb_typeof(active_record.settings->'identity') = 'object'
      AND jsonb_typeof(active_record.settings->'identity'->'qualification') = 'string'
    THEN active_record.settings->'identity'->>'qualification'
    ELSE NULL
  END;
  identity_evidence := NULL;
  privacy_evidence := NULL;
  FOR qualification_id IN
    SELECT candidate FROM (
      SELECT identity_qualification_id AS candidate WHERE identity_qualification_id IS NOT NULL
      UNION
      SELECT 'privacy-controls.1'::text
    ) candidates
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
      IF qualification_id = 'privacy-controls.1' THEN
        privacy_evidence := qualification_evidence;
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
    'privacyQualification', privacy_evidence
  );
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION privacy_access.active_privacy_snapshot(public.governance_environment, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION privacy_access.active_privacy_snapshot(public.governance_environment, text)
  TO resume_privacy_runtime;
--> statement-breakpoint
CREATE FUNCTION policy_access.is_identity_qualified(
  bound_environment public.governance_environment,
  bound_issuer text,
  bound_provider_max_session_age_ms bigint,
  bound_provider_activity_qualified boolean,
  bound_provider_token_lifetime_ms bigint,
  snapshot jsonb,
  identity_qualification jsonb,
  now_ms bigint
) RETURNS boolean
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  id_section jsonb;
  id_policy jsonb;
  max_session_age_ms bigint;
  max_provider_idle_ms bigint;
  prov_max_session_age_ms bigint;
  prov_token_lifetime_ms bigint;
  expires_at_ms bigint;
BEGIN
  IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development') THEN
    RETURN false;
  END IF;
  IF bound_issuer IS NULL OR btrim(bound_issuer) = '' THEN
    RETURN false;
  END IF;
  IF bound_provider_max_session_age_ms IS NULL
    OR bound_provider_max_session_age_ms <= 0
    OR bound_provider_max_session_age_ms > (86400000::bigint * 365)
  THEN
    RETURN false;
  END IF;
  IF bound_provider_activity_qualified IS NULL THEN
    RETURN false;
  END IF;
  IF bound_provider_token_lifetime_ms IS NULL
    OR bound_provider_token_lifetime_ms < 1000
    OR bound_provider_token_lifetime_ms > 300000
  THEN
    RETURN false;
  END IF;
  IF now_ms IS NULL OR now_ms < 0 THEN
    RETURN false;
  END IF;

  IF snapshot IS NULL
    OR jsonb_typeof(snapshot) IS DISTINCT FROM 'object'
    OR snapshot->>'environment' IS DISTINCT FROM bound_environment::text
    OR snapshot->'schemaVersion' IS DISTINCT FROM '1'::jsonb
    OR jsonb_typeof(snapshot->'source') IS DISTINCT FROM 'object'
    OR snapshot->'source'->>'kind' IS DISTINCT FROM 'published'
    OR jsonb_typeof(snapshot->'source'->'publication') IS DISTINCT FROM 'object'
    OR (snapshot->'source'->'publication'->>'id') IS NULL
    OR (snapshot->'source'->'publication'->>'id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    OR jsonb_typeof(snapshot->'source'->'catalog') IS DISTINCT FROM 'object'
    OR (snapshot->'source'->'catalog'->>'id') IS NULL
    OR (snapshot->'source'->'catalog'->>'id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    OR jsonb_typeof(snapshot->'policies') IS DISTINCT FROM 'object'
  THEN
    RETURN false;
  END IF;

  id_section := snapshot->'policies'->'identity';
  IF id_section IS NULL
    OR jsonb_typeof(id_section) IS DISTINCT FROM 'object'
    OR NOT (id_section ?& ARRAY['policy', 'qualification'])
    OR (SELECT count(*) FROM jsonb_object_keys(id_section)) <> 2
    OR jsonb_typeof(id_section->'qualification') IS DISTINCT FROM 'string'
    OR (id_section->>'qualification') IS NULL
    OR (id_section->>'qualification') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
  THEN
    RETURN false;
  END IF;

  id_policy := id_section->'policy';
  IF id_policy IS NULL
    OR jsonb_typeof(id_policy) IS DISTINCT FROM 'object'
    OR NOT (id_policy ?& ARRAY[
      'schemaVersion', 'version', 'environment', 'enrollment',
      'clockSkewMs', 'providerAttemptTimeoutMs', 'authRequestDeadlineMs',
      'maxSessionAgeMs', 'retry', 'rates'
    ])
    OR EXISTS (
      SELECT FROM jsonb_object_keys(id_policy) k
      WHERE k NOT IN (
        'schemaVersion', 'version', 'environment', 'enrollment',
        'clockSkewMs', 'providerAttemptTimeoutMs', 'authRequestDeadlineMs',
        'maxSessionAgeMs', 'maxProviderIdleMs', 'retry', 'rates'
      )
    )
    OR id_policy->'schemaVersion' IS DISTINCT FROM '1'::jsonb
    OR jsonb_typeof(id_policy->'version') IS DISTINCT FROM 'string'
    OR (id_policy->>'version') IS NULL
    OR (id_policy->>'version') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR id_policy->>'environment' IS DISTINCT FROM bound_environment::text
    OR jsonb_typeof(id_policy->'enrollment') IS DISTINCT FROM 'string'
    OR (id_policy->>'enrollment') IS NULL
    OR (id_policy->>'enrollment') NOT IN ('closed', 'restricted-verification')
    OR jsonb_typeof(id_policy->'clockSkewMs') IS DISTINCT FROM 'number'
    OR jsonb_typeof(id_policy->'providerAttemptTimeoutMs') IS DISTINCT FROM 'number'
    OR jsonb_typeof(id_policy->'authRequestDeadlineMs') IS DISTINCT FROM 'number'
    OR jsonb_typeof(id_policy->'retry') IS DISTINCT FROM 'object'
    OR jsonb_typeof(id_policy->'rates') IS DISTINCT FROM 'object'
  THEN
    RETURN false;
  END IF;

  IF jsonb_typeof(id_policy->'maxSessionAgeMs') IS DISTINCT FROM 'number'
    OR (id_policy->>'maxSessionAgeMs') IS NULL
    OR (id_policy->>'maxSessionAgeMs') !~ '^[1-9][0-9]{0,18}$'
  THEN
    RETURN false;
  END IF;
  IF (id_policy->>'maxSessionAgeMs')::numeric > 9223372036854775807::numeric THEN
    RETURN false;
  END IF;
  max_session_age_ms := (id_policy->>'maxSessionAgeMs')::bigint;
  IF max_session_age_ms <= 0
    OR max_session_age_ms > (86400000::bigint * 365)
    OR max_session_age_ms > bound_provider_max_session_age_ms
  THEN
    RETURN false;
  END IF;

  IF id_policy ? 'maxProviderIdleMs' THEN
    IF bound_provider_activity_qualified IS NOT TRUE THEN
      RETURN false;
    END IF;
    IF jsonb_typeof(id_policy->'maxProviderIdleMs') IS DISTINCT FROM 'number'
      OR (id_policy->>'maxProviderIdleMs') IS NULL
      OR (id_policy->>'maxProviderIdleMs') !~ '^[1-9][0-9]{0,18}$'
    THEN
      RETURN false;
    END IF;
    IF (id_policy->>'maxProviderIdleMs')::numeric > 9223372036854775807::numeric THEN
      RETURN false;
    END IF;
    max_provider_idle_ms := (id_policy->>'maxProviderIdleMs')::bigint;
    IF max_provider_idle_ms <= 0 OR max_provider_idle_ms > max_session_age_ms THEN
      RETURN false;
    END IF;
  END IF;

  IF identity_qualification IS NULL OR jsonb_typeof(identity_qualification) IS DISTINCT FROM 'object' THEN
    RETURN false;
  END IF;
  IF NOT (identity_qualification ?& ARRAY[
    'kind', 'id', 'environment', 'issuer',
    'providerMaxSessionAgeMs', 'providerActivityQualified',
    'providerTokenLifetimeMs', 'inviteOnly', 'status', 'source'
  ]) THEN
    RETURN false;
  END IF;
  IF EXISTS (
    SELECT FROM jsonb_object_keys(identity_qualification) k
    WHERE k NOT IN (
      'kind', 'id', 'environment', 'issuer',
      'providerMaxSessionAgeMs', 'providerActivityQualified',
      'providerTokenLifetimeMs', 'inviteOnly', 'status', 'expiresAtMs', 'source'
    )
  ) THEN
    RETURN false;
  END IF;

  IF identity_qualification->>'kind' IS DISTINCT FROM 'identity-verification'
    OR identity_qualification->>'id' IS DISTINCT FROM (id_section->>'qualification')
    OR identity_qualification->>'environment' IS DISTINCT FROM bound_environment::text
    OR identity_qualification->>'issuer' IS DISTINCT FROM bound_issuer
    OR identity_qualification->>'status' IS DISTINCT FROM 'current'
    OR identity_qualification->>'source' IS DISTINCT FROM 'local-publication'
    OR identity_qualification->'inviteOnly' IS DISTINCT FROM 'true'::jsonb
  THEN
    RETURN false;
  END IF;

  IF jsonb_typeof(identity_qualification->'providerMaxSessionAgeMs') IS DISTINCT FROM 'number'
    OR (identity_qualification->>'providerMaxSessionAgeMs') IS NULL
    OR (identity_qualification->>'providerMaxSessionAgeMs') !~ '^[1-9][0-9]{0,18}$'
  THEN
    RETURN false;
  END IF;
  IF (identity_qualification->>'providerMaxSessionAgeMs')::numeric > 9223372036854775807::numeric THEN
    RETURN false;
  END IF;
  prov_max_session_age_ms := (identity_qualification->>'providerMaxSessionAgeMs')::bigint;
  IF prov_max_session_age_ms <> bound_provider_max_session_age_ms THEN
    RETURN false;
  END IF;

  IF jsonb_typeof(identity_qualification->'providerActivityQualified') IS DISTINCT FROM 'boolean'
    OR (identity_qualification->'providerActivityQualified')::boolean IS DISTINCT FROM bound_provider_activity_qualified
  THEN
    RETURN false;
  END IF;

  IF jsonb_typeof(identity_qualification->'providerTokenLifetimeMs') IS DISTINCT FROM 'number'
    OR (identity_qualification->>'providerTokenLifetimeMs') IS NULL
    OR (identity_qualification->>'providerTokenLifetimeMs') !~ '^[1-9][0-9]{0,18}$'
  THEN
    RETURN false;
  END IF;
  IF (identity_qualification->>'providerTokenLifetimeMs')::numeric > 9223372036854775807::numeric THEN
    RETURN false;
  END IF;
  prov_token_lifetime_ms := (identity_qualification->>'providerTokenLifetimeMs')::bigint;
  IF prov_token_lifetime_ms <> bound_provider_token_lifetime_ms THEN
    RETURN false;
  END IF;

  IF identity_qualification ? 'expiresAtMs' THEN
    IF jsonb_typeof(identity_qualification->'expiresAtMs') IS DISTINCT FROM 'number'
      OR (identity_qualification->>'expiresAtMs') IS NULL
      OR (identity_qualification->>'expiresAtMs') !~ '^[1-9][0-9]{0,18}$'
    THEN
      RETURN false;
    END IF;
    IF (identity_qualification->>'expiresAtMs')::numeric > 9223372036854775807::numeric THEN
      RETURN false;
    END IF;
    expires_at_ms := (identity_qualification->>'expiresAtMs')::bigint;
    IF expires_at_ms <= now_ms THEN
      RETURN false;
    END IF;
  END IF;

  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION policy_access.is_identity_qualified(
  public.governance_environment, text, bigint, boolean, bigint, jsonb, jsonb, bigint
) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION policy_access.is_legal_snapshot_valid(
  bound_environment public.governance_environment,
  snapshot jsonb,
  legal_qualification jsonb,
  bundle_snapshot jsonb,
  now_ms bigint
) RETURNS boolean
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  legal_section jsonb;
  notice_obj jsonb;
  contractual_obj jsonb;
  docs_obj jsonb;
  tos_doc jsonb;
  refund_doc jsonb;
  linked_notice jsonb;
  change_notice jsonb;
  reacceptance_required boolean;
  expires_at_ms bigint;
BEGIN
  IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development') THEN
    RETURN false;
  END IF;
  IF now_ms IS NULL OR now_ms < 0 THEN
    RETURN false;
  END IF;
  IF snapshot IS NULL
    OR jsonb_typeof(snapshot) IS DISTINCT FROM 'object'
    OR snapshot->>'environment' IS DISTINCT FROM bound_environment::text
    OR snapshot->'schemaVersion' IS DISTINCT FROM '1'::jsonb
    OR jsonb_typeof(snapshot->'policies') IS DISTINCT FROM 'object'
    OR jsonb_typeof(snapshot->'source') IS DISTINCT FROM 'object'
    OR snapshot->'source'->>'kind' IS DISTINCT FROM 'published'
    OR jsonb_typeof(snapshot->'source'->'publication') IS DISTINCT FROM 'object'
    OR (snapshot->'source'->'publication'->>'id') IS NULL
    OR (snapshot->'source'->'publication'->>'id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    OR jsonb_typeof(snapshot->'source'->'catalog') IS DISTINCT FROM 'object'
    OR (snapshot->'source'->'catalog'->>'id') IS NULL
    OR (snapshot->'source'->'catalog'->>'id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  THEN
    RETURN false;
  END IF;

  legal_section := snapshot->'policies'->'legal';
  IF legal_section IS NULL
    OR jsonb_typeof(legal_section) IS DISTINCT FROM 'object'
    OR NOT (legal_section ?& ARRAY['schemaVersion', 'version', 'environment', 'qualification', 'notice', 'contractual'])
    OR (SELECT count(*) FROM jsonb_object_keys(legal_section)) <> 6
    OR legal_section->'schemaVersion' IS DISTINCT FROM '1'::jsonb
    OR legal_section->>'environment' IS DISTINCT FROM bound_environment::text
    OR (legal_section->>'version') IS NULL
    OR (legal_section->>'version') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR (legal_section->>'qualification') IS NULL
    OR (legal_section->>'qualification') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
  THEN
    RETURN false;
  END IF;

  notice_obj := legal_section->'notice';
  contractual_obj := legal_section->'contractual';
  IF notice_obj IS NULL
    OR jsonb_typeof(notice_obj) IS DISTINCT FROM 'object'
    OR NOT (notice_obj ?& ARRAY['version', 'documentVersion', 'title', 'summary', 'bodyPlainText', 'digestSha256', 'changeNotice'])
    OR (notice_obj->>'version') IS NULL
    OR (notice_obj->>'version') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR (notice_obj->>'documentVersion') IS NULL
    OR (notice_obj->>'documentVersion') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR (notice_obj->>'digestSha256') IS NULL
    OR (notice_obj->>'digestSha256') !~ '^[0-9a-f]{64}$'
  THEN
    RETURN false;
  END IF;

  IF contractual_obj IS NULL
    OR jsonb_typeof(contractual_obj) IS DISTINCT FROM 'object'
    OR NOT (contractual_obj ?& ARRAY['version', 'materialVersion', 'bundleDigestSha256', 'acceptanceScope', 'linkedPrivacyNotice', 'documents', 'changeNotice'])
    OR (contractual_obj->>'version') IS NULL
    OR (contractual_obj->>'version') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR (contractual_obj->>'materialVersion') IS NULL
    OR (contractual_obj->>'materialVersion') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR (contractual_obj->>'bundleDigestSha256') IS NULL
    OR (contractual_obj->>'bundleDigestSha256') !~ '^[0-9a-f]{64}$'
  THEN
    RETURN false;
  END IF;

  docs_obj := contractual_obj->'documents';
  IF docs_obj IS NULL
    OR jsonb_typeof(docs_obj) IS DISTINCT FROM 'object'
    OR NOT (docs_obj ?& ARRAY['terms-of-service', 'refund-pass-terms'])
    OR (SELECT count(*) FROM jsonb_object_keys(docs_obj)) <> 2
  THEN
    RETURN false;
  END IF;
  tos_doc := docs_obj->'terms-of-service';
  refund_doc := docs_obj->'refund-pass-terms';
  IF tos_doc IS NULL
    OR refund_doc IS NULL
    OR jsonb_typeof(tos_doc) IS DISTINCT FROM 'object'
    OR jsonb_typeof(refund_doc) IS DISTINCT FROM 'object'
    OR (tos_doc->>'version') IS NULL
    OR (tos_doc->>'version') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR (tos_doc->>'digestSha256') IS NULL
    OR (tos_doc->>'digestSha256') !~ '^[0-9a-f]{64}$'
    OR (refund_doc->>'version') IS NULL
    OR (refund_doc->>'version') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR (refund_doc->>'digestSha256') IS NULL
    OR (refund_doc->>'digestSha256') !~ '^[0-9a-f]{64}$'
  THEN
    RETURN false;
  END IF;

  change_notice := contractual_obj->'changeNotice';
  IF change_notice IS NULL
    OR jsonb_typeof(change_notice) IS DISTINCT FROM 'object'
    OR jsonb_typeof(change_notice->'reacceptanceRequired') IS DISTINCT FROM 'boolean'
    OR (change_notice->>'kind') IS NULL
    OR change_notice->>'kind' NOT IN ('initial', 'clarification', 'material')
  THEN
    RETURN false;
  END IF;
  reacceptance_required := (change_notice->'reacceptanceRequired')::boolean;
  IF reacceptance_required IS TRUE AND (contractual_obj->>'materialVersion') IS DISTINCT FROM (contractual_obj->>'version') THEN
    RETURN false;
  END IF;
  IF (change_notice->>'kind') IN ('initial', 'material') AND reacceptance_required IS NOT TRUE THEN
    RETURN false;
  END IF;

  IF bundle_snapshot IS NULL
    OR jsonb_typeof(bundle_snapshot) IS DISTINCT FROM 'object'
    OR bundle_snapshot->>'publicationId' IS DISTINCT FROM (snapshot->'source'->'publication'->>'id')
    OR bundle_snapshot->>'environment' IS DISTINCT FROM bound_environment::text
    OR bundle_snapshot->>'catalogId' IS DISTINCT FROM (snapshot->'source'->'catalog'->>'id')
    OR bundle_snapshot->>'sectionVersion' IS DISTINCT FROM (legal_section->>'version')
    OR bundle_snapshot->>'contractualVersion' IS DISTINCT FROM (contractual_obj->>'version')
    OR bundle_snapshot->>'materialVersion' IS DISTINCT FROM (contractual_obj->>'materialVersion')
    OR bundle_snapshot->>'bundleDigestSha256' IS DISTINCT FROM (contractual_obj->>'bundleDigestSha256')
    OR bundle_snapshot->>'noticeVersion' IS DISTINCT FROM (notice_obj->>'version')
    OR bundle_snapshot->>'noticeDigestSha256' IS DISTINCT FROM (notice_obj->>'digestSha256')
    OR (bundle_snapshot->'legalPolicy') IS DISTINCT FROM legal_section
  THEN
    RETURN false;
  END IF;

  IF legal_qualification IS NULL
    OR jsonb_typeof(legal_qualification) IS DISTINCT FROM 'object'
    OR NOT (legal_qualification ?& ARRAY['kind', 'id', 'environment', 'status', 'contractual', 'notice', 'source'])
    OR EXISTS (
      SELECT FROM jsonb_object_keys(legal_qualification) k
      WHERE k NOT IN ('kind', 'id', 'environment', 'status', 'expiresAtMs', 'contractual', 'notice', 'source')
    )
    OR legal_qualification->>'kind' IS DISTINCT FROM 'legal-policy-acceptance'
    OR legal_qualification->>'id' IS DISTINCT FROM (legal_section->>'qualification')
    OR legal_qualification->>'environment' IS DISTINCT FROM bound_environment::text
    OR legal_qualification->>'status' IS DISTINCT FROM 'current'
    OR legal_qualification->>'source' IS DISTINCT FROM 'local-publication'
    OR jsonb_typeof(legal_qualification->'contractual') IS DISTINCT FROM 'object'
    OR jsonb_typeof(legal_qualification->'notice') IS DISTINCT FROM 'object'
    OR (legal_qualification->'contractual'->>'bundleDigestSha256') IS DISTINCT FROM (contractual_obj->>'bundleDigestSha256')
    OR (legal_qualification->'contractual'->'marketScope') IS DISTINCT FROM (contractual_obj->'acceptanceScope'->'marketScope')
    OR (legal_qualification->'contractual'->'offerScope') IS DISTINCT FROM (contractual_obj->'acceptanceScope'->'offerScope')
    OR (legal_qualification->'notice'->>'digestSha256') IS DISTINCT FROM (notice_obj->>'digestSha256')
    OR jsonb_typeof(legal_qualification->'contractual'->'allowClarificationNoReacceptance') IS DISTINCT FROM 'boolean'
    OR jsonb_typeof(legal_qualification->'contractual'->'requiresPrivacyNoticeBinding') IS DISTINCT FROM 'boolean'
  THEN
    RETURN false;
  END IF;

  IF legal_qualification ? 'expiresAtMs' THEN
    IF jsonb_typeof(legal_qualification->'expiresAtMs') IS DISTINCT FROM 'number'
      OR (legal_qualification->>'expiresAtMs') IS NULL
      OR (legal_qualification->>'expiresAtMs') !~ '^[1-9][0-9]{0,18}$'
    THEN
      RETURN false;
    END IF;
    IF (legal_qualification->>'expiresAtMs')::numeric > 9223372036854775807::numeric THEN
      RETURN false;
    END IF;
    expires_at_ms := (legal_qualification->>'expiresAtMs')::bigint;
    IF expires_at_ms <= now_ms THEN
      RETURN false;
    END IF;
  END IF;

  linked_notice := contractual_obj->'linkedPrivacyNotice';
  IF jsonb_typeof(linked_notice) = 'object' THEN
    IF (legal_qualification->'contractual'->'requiresPrivacyNoticeBinding') IS DISTINCT FROM 'true'::jsonb
      OR (linked_notice->>'requiredNoticeDocumentVersion') IS DISTINCT FROM (notice_obj->>'documentVersion')
      OR (linked_notice->>'requiredNoticeDigestSha256') IS DISTINCT FROM (notice_obj->>'digestSha256')
    THEN
      RETURN false;
    END IF;
  ELSIF linked_notice IS NULL OR jsonb_typeof(linked_notice) = 'null' THEN
    IF (legal_qualification->'contractual'->'requiresPrivacyNoticeBinding') IS DISTINCT FROM 'false'::jsonb THEN
      RETURN false;
    END IF;
  ELSE
    RETURN false;
  END IF;

  IF reacceptance_required IS NOT TRUE AND (
    (change_notice->>'kind') IS DISTINCT FROM 'clarification'
    OR (legal_qualification->'contractual'->'allowClarificationNoReacceptance') IS DISTINCT FROM 'true'::jsonb
  ) THEN
    RETURN false;
  END IF;

  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION policy_access.is_legal_snapshot_valid(
  public.governance_environment, jsonb, jsonb, jsonb, bigint
) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION eligibility_access.is_market_qualified(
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
  statement_text text;
  statement_digest text;
  expires_at_ms bigint;
BEGIN
  IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development') THEN
    RETURN false;
  END IF;
  IF now_ms IS NULL OR now_ms < 0 THEN
    RETURN false;
  END IF;
  IF quals IS NULL OR jsonb_typeof(quals) IS DISTINCT FROM 'array' THEN
    RETURN false;
  END IF;
  IF market_entry IS NULL
    OR jsonb_typeof(market_entry) IS DISTINCT FROM 'object'
    OR (market_entry->>'code') IS NULL
    OR char_length(market_entry->>'code') NOT BETWEEN 2 AND 32
    OR (market_entry->>'code') !~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'
    OR (market_entry->>'qualification') IS NULL
    OR (market_entry->>'qualification') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR jsonb_typeof(market_entry->'minimumAgeYears') IS DISTINCT FROM 'number'
    OR (market_entry->>'minimumAgeYears') IS NULL
    OR (market_entry->>'minimumAgeYears') !~ '^[0-9]{1,3}$'
    OR jsonb_typeof(market_entry->'statement') IS DISTINCT FROM 'object'
    OR (market_entry->'statement'->>'version') IS NULL
    OR (market_entry->'statement'->>'version') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR jsonb_typeof(market_entry->'statement'->'text') IS DISTINCT FROM 'string'
  THEN
    RETURN false;
  END IF;
  statement_text := market_entry->'statement'->>'text';
  IF statement_text IS NULL OR btrim(statement_text) = '' OR octet_length(statement_text) > 8192 THEN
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
    OR jsonb_typeof(qual_record->'markets') IS DISTINCT FROM 'array'
    OR jsonb_array_length(qual_record->'markets') < 1
    OR jsonb_array_length(qual_record->'markets') > 64
  THEN
    RETURN false;
  END IF;

  IF qual_record ? 'expiresAtMs' THEN
    IF jsonb_typeof(qual_record->'expiresAtMs') IS DISTINCT FROM 'number'
      OR (qual_record->>'expiresAtMs') IS NULL
      OR (qual_record->>'expiresAtMs') !~ '^[1-9][0-9]{0,18}$'
    THEN
      RETURN false;
    END IF;
    IF (qual_record->>'expiresAtMs')::numeric > 9223372036854775807::numeric THEN
      RETURN false;
    END IF;
    expires_at_ms := (qual_record->>'expiresAtMs')::bigint;
    IF expires_at_ms <= now_ms THEN
      RETURN false;
    END IF;
  END IF;

  matched_market := NULL;
  FOR qual_market IN SELECT value FROM jsonb_array_elements(qual_record->'markets')
  LOOP
    IF qual_market IS NULL
      OR jsonb_typeof(qual_market) IS DISTINCT FROM 'object'
      OR NOT (qual_market ?& ARRAY['code', 'minimumAgeYears', 'statementVersion', 'statementDigest'])
      OR (SELECT count(*) FROM jsonb_object_keys(qual_market)) <> 4
      OR qual_market->>'code' IS NULL
      OR char_length(qual_market->>'code') NOT BETWEEN 2 AND 32
      OR (qual_market->>'code') !~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'
      OR (qual_market->>'code') = ANY(seen_codes)
      OR jsonb_typeof(qual_market->'minimumAgeYears') IS DISTINCT FROM 'number'
      OR (qual_market->>'minimumAgeYears') IS NULL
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

  statement_digest := encode(pg_catalog.sha256(convert_to(statement_text, 'UTF8')), 'hex');
  IF statement_digest IS NULL OR matched_market->>'statementDigest' IS DISTINCT FROM statement_digest THEN
    RETURN false;
  END IF;
  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION eligibility_access.is_market_qualified(
  public.governance_environment, jsonb, jsonb, bigint
) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION policy_access.append_acceptance(
  bound_environment public.governance_environment,
  bound_deployment text,
  bound_issuer text,
  bound_provider_max_session_age_ms bigint,
  bound_provider_activity_qualified boolean,
  bound_provider_token_lifetime_ms bigint,
  bound_subject text,
  expected_contractual_version text,
  expected_bundle_digest text,
  requested_market text,
  requested_offer_id text,
  requested_source_context text,
  p_request_id uuid,
  p_request_digest text
) RETURNS TABLE(
  status text,
  event_id uuid,
  decision text,
  source_context text,
  section_version text,
  contractual_version text,
  material_version text,
  bundle_digest_sha256 text,
  document_versions jsonb,
  notice_document_version text,
  notice_digest_sha256 text,
  market_scope jsonb,
  offer_scope jsonb,
  accepted_market text,
  accepted_offer_id text,
  publication_id uuid,
  catalog_id uuid,
  qualification_id text,
  account_revision integer,
  occurred_at timestamp with time zone
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  scope_outcome text;
  scoped_account uuid;
  existing public.policy_acceptance_events%ROWTYPE;
  latest_id uuid;
  latest_revision integer;
  inserted public.policy_acceptance_events%ROWTYPE;
  context_account text;
  active_payload jsonb;
  snapshot jsonb;
  identity_qualification jsonb;
  legal_qualification jsonb;
  bundle_snapshot jsonb;
  legal_section jsonb;
  contractual_obj jsonb;
  notice_obj jsonb;
  docs_obj jsonb;
  doc_versions jsonb;
  linked_notice jsonb;
  resolved_notice_doc_ver text := NULL;
  resolved_notice_digest text := NULL;
  now_ms bigint;
BEGIN
  IF p_request_id IS NULL OR p_request_digest IS NULL OR p_request_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid policy acceptance request digest' USING ERRCODE = '23514';
  END IF;
  IF requested_source_context IS NULL OR requested_source_context NOT IN ('checkout_gate', 'settings', 'reacceptance_notice') THEN
    RAISE EXCEPTION 'Invalid policy acceptance source context' USING ERRCODE = '23514';
  END IF;
  IF requested_market IS NOT NULL AND (
    char_length(requested_market) NOT BETWEEN 2 AND 32
    OR requested_market !~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'
  ) THEN
    RAISE EXCEPTION 'Invalid market scope format' USING ERRCODE = '23514';
  END IF;
  IF requested_offer_id IS NOT NULL AND requested_offer_id !~ '^[a-z0-9][a-z0-9.-]{0,63}$' THEN
    RAISE EXCEPTION 'Invalid offer scope identifier' USING ERRCODE = '23514';
  END IF;
  IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development') THEN
    RETURN QUERY SELECT 'unavailable'::text,
      NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::jsonb, NULL::jsonb, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::text, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT s.outcome, s.account_id INTO scope_outcome, scoped_account
    FROM policy_access.scope_policy_account(
      bound_environment, bound_issuer, bound_subject, true, true
    ) s;
  IF scope_outcome IS DISTINCT FROM 'verified' OR scoped_account IS NULL THEN
    RETURN QUERY SELECT COALESCE(scope_outcome, 'access_denied'),
      NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::jsonb, NULL::jsonb, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::text, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  context_account := nullif(current_setting('resume_studio.account_id', true), '');
  IF context_account IS NULL OR context_account <> scoped_account::text THEN
    RETURN QUERY SELECT 'access_denied'::text,
      NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::jsonb, NULL::jsonb, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::text, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT e.* INTO existing FROM public.policy_acceptance_events e
    WHERE e.account_id = scoped_account AND e.request_id = p_request_id
    FOR SHARE;
  IF FOUND THEN
    IF existing.request_digest = p_request_digest THEN
      RETURN QUERY SELECT 'replayed'::text, existing.id, existing.decision, existing.source_context,
        existing.section_version, existing.contractual_version, existing.material_version,
        existing.bundle_digest_sha256, existing.document_versions,
        existing.notice_document_version, existing.notice_digest_sha256,
        existing.market_scope, existing.offer_scope,
        existing.accepted_market, existing.accepted_offer_id,
        existing.publication_id, existing.catalog_id, existing.qualification_id,
        existing.account_revision, existing.occurred_at;
    ELSE
      RETURN QUERY SELECT 'idempotency_conflict'::text,
        NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text,
        NULL::jsonb, NULL::text, NULL::text, NULL::jsonb, NULL::jsonb, NULL::text, NULL::text,
        NULL::uuid, NULL::uuid, NULL::text, NULL::integer, NULL::timestamptz;
    END IF;
    RETURN;
  END IF;

  active_payload := policy_access.active_legal_snapshot(bound_environment, bound_deployment);
  IF active_payload IS NULL THEN
    RETURN QUERY SELECT 'unavailable'::text,
      NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::jsonb, NULL::jsonb, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::text, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;

  snapshot := active_payload->'snapshot';
  identity_qualification := active_payload->'identityQualification';
  legal_qualification := active_payload->'legalQualification';
  bundle_snapshot := active_payload->'bundleSnapshot';
  now_ms := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;

  IF policy_access.is_identity_qualified(
       bound_environment, bound_issuer, bound_provider_max_session_age_ms,
       bound_provider_activity_qualified, bound_provider_token_lifetime_ms,
       snapshot, identity_qualification, now_ms
     ) IS NOT TRUE
    OR policy_access.is_legal_snapshot_valid(
       bound_environment, snapshot, legal_qualification, bundle_snapshot, now_ms
     ) IS NOT TRUE
  THEN
    RETURN QUERY SELECT 'unavailable'::text,
      NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::jsonb, NULL::jsonb, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::text, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;

  legal_section := snapshot->'policies'->'legal';
  contractual_obj := legal_section->'contractual';
  notice_obj := legal_section->'notice';
  docs_obj := contractual_obj->'documents';

  IF requested_market IS NOT NULL AND policy_access.scope_allows(
    contractual_obj->'acceptanceScope'->'marketScope', 'all-qualified', 'markets', requested_market
  ) IS NOT TRUE THEN
    RETURN QUERY SELECT 'scope_unavailable'::text,
      NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::jsonb, NULL::jsonb, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::text, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  IF requested_offer_id IS NOT NULL AND policy_access.scope_allows(
    contractual_obj->'acceptanceScope'->'offerScope', 'all-active', 'offerIds', requested_offer_id
  ) IS NOT TRUE THEN
    RETURN QUERY SELECT 'scope_unavailable'::text,
      NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::jsonb, NULL::jsonb, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::text, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;

  IF expected_contractual_version IS NULL
    OR expected_bundle_digest IS NULL
    OR (contractual_obj->>'version') IS DISTINCT FROM expected_contractual_version
    OR (contractual_obj->>'bundleDigestSha256') IS DISTINCT FROM expected_bundle_digest
  THEN
    RETURN QUERY SELECT 'stale_policy'::text,
      NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::jsonb, NULL::jsonb, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::text, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;

  doc_versions := jsonb_build_object(
    'terms-of-service', jsonb_build_object(
      'version', docs_obj->'terms-of-service'->>'version',
      'digestSha256', docs_obj->'terms-of-service'->>'digestSha256'
    ),
    'refund-pass-terms', jsonb_build_object(
      'version', docs_obj->'refund-pass-terms'->>'version',
      'digestSha256', docs_obj->'refund-pass-terms'->>'digestSha256'
    )
  );
  linked_notice := contractual_obj->'linkedPrivacyNotice';
  IF jsonb_typeof(linked_notice) = 'object' THEN
    resolved_notice_doc_ver := notice_obj->>'documentVersion';
    resolved_notice_digest := notice_obj->>'digestSha256';
  END IF;

  SELECT e.id, e.account_revision INTO latest_id, latest_revision
    FROM public.policy_acceptance_events e
    WHERE e.account_id = scoped_account
    ORDER BY e.account_revision DESC
    LIMIT 1;

  INSERT INTO public.policy_acceptance_events (
    account_id, decision, origin, source_context,
    section_version, contractual_version, material_version, bundle_digest_sha256,
    document_versions, notice_document_version, notice_digest_sha256,
    market_scope, offer_scope, accepted_market, accepted_offer_id,
    publication_id, catalog_id, qualification_id,
    request_id, request_digest, account_revision, prior_event_id
  ) VALUES (
    scoped_account, 'accepted', 'candidate', requested_source_context,
    legal_section->>'version', contractual_obj->>'version', contractual_obj->>'materialVersion',
    contractual_obj->>'bundleDigestSha256',
    doc_versions, resolved_notice_doc_ver, resolved_notice_digest,
    contractual_obj->'acceptanceScope'->'marketScope', contractual_obj->'acceptanceScope'->'offerScope',
    requested_market, requested_offer_id,
    (snapshot->'source'->'publication'->>'id')::uuid,
    (snapshot->'source'->'catalog'->>'id')::uuid,
    legal_section->>'qualification',
    p_request_id, p_request_digest,
    COALESCE(latest_revision, 0) + 1, latest_id
  ) RETURNING * INTO inserted;

  RETURN QUERY SELECT 'recorded'::text, inserted.id, inserted.decision, inserted.source_context,
    inserted.section_version, inserted.contractual_version, inserted.material_version,
    inserted.bundle_digest_sha256, inserted.document_versions,
    inserted.notice_document_version, inserted.notice_digest_sha256,
    inserted.market_scope, inserted.offer_scope,
    inserted.accepted_market, inserted.accepted_offer_id,
    inserted.publication_id, inserted.catalog_id, inserted.qualification_id,
    inserted.account_revision, inserted.occurred_at;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION policy_access.append_acceptance(
  public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, text, text, text, uuid, text
) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION policy_access.append_acceptance(
  public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, text, text, text, uuid, text
) TO resume_policy_runtime;
--> statement-breakpoint
CREATE FUNCTION policy_access.verify_purchase_admission(
  bound_environment public.governance_environment,
  bound_deployment text,
  bound_issuer text,
  bound_provider_max_session_age_ms bigint,
  bound_provider_activity_qualified boolean,
  bound_provider_token_lifetime_ms bigint,
  bound_subject text,
  requested_market text,
  requested_offer_id text
) RETURNS TABLE(
  outcome text,
  account_id uuid,
  eligibility_event_id uuid,
  eligibility_publication_id uuid,
  eligibility_policy_version text,
  eligibility_statement_version text,
  eligibility_qualification_id text,
  acceptance_id uuid,
  policy_publication_id uuid,
  policy_catalog_id uuid,
  contractual_version text,
  material_version text,
  bundle_digest_sha256 text,
  document_versions jsonb,
  notice_document_version text,
  notice_digest_sha256 text,
  legal_qualification_id text,
  accepted_at timestamp with time zone
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  resolved_account uuid;
  resolved_identity uuid;
  active_record record;
  bundle_record public.policy_bundle_snapshots%ROWTYPE;
  bundle_snapshot jsonb := NULL;
  snapshot jsonb;
  identity_qualification_id text;
  legal_qual_id text;
  eligibility_qual_ids text[];
  qual_id text;
  qual_evidence jsonb;
  identity_evidence jsonb := NULL;
  legal_evidence jsonb := NULL;
  eligibility_evidences jsonb := '[]'::jsonb;
  now_ms bigint;
  eligibility_section jsonb;
  market_elem jsonb;
  seen_markets text[] := ARRAY[]::text[];
  stmt_obj jsonb;
  stmt_text text;
  qualified_count integer := 0;
  requested_market_elem jsonb := NULL;
  requested_market_qualified boolean := false;
  attested_market_elem jsonb := NULL;
  attested_market_qualified boolean := false;
  latest_elig public.eligibility_events%ROWTYPE;
  has_latest_elig boolean := false;
  legal_section jsonb;
  contractual_obj jsonb;
  notice_obj jsonb;
  linked_notice jsonb;
  latest_policy public.policy_acceptance_events%ROWTYPE;
  has_latest_policy boolean := false;
BEGIN
  IF requested_market IS NULL
    OR char_length(requested_market) NOT BETWEEN 2 AND 32
    OR requested_market !~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'
    OR requested_offer_id IS NULL
    OR requested_offer_id !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
  THEN
    RETURN QUERY SELECT 'invalid_request'::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development')
    OR bound_deployment IS NULL OR btrim(bound_deployment) = ''
  THEN
    RETURN QUERY SELECT 'unavailable'::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF bound_issuer IS NULL OR btrim(bound_issuer) = ''
    OR bound_subject IS NULL OR btrim(bound_subject) = ''
  THEN
    RETURN QUERY SELECT 'access_denied'::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  -- Global lock order: #1 configuration -> #2 account/identity -> #3 eligibility -> #5 policy -> #6 sorted qualifications.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:configuration:' || bound_environment::text, 0));

  SELECT i.account_id INTO resolved_account
    FROM public.auth_identities i
    WHERE i.provider = 'clerk' AND i.issuer = bound_issuer AND i.subject = bound_subject;
  IF resolved_account IS NULL THEN
    RETURN QUERY SELECT 'setup_required'::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  PERFORM a.id FROM public.accounts a
    WHERE a.id = resolved_account AND a.state = 'active' AND a.deleted_at IS NULL
    FOR SHARE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'access_denied'::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT i.id INTO resolved_identity
    FROM public.auth_identities i
    WHERE i.provider = 'clerk' AND i.issuer = bound_issuer AND i.subject = bound_subject
      AND i.account_id = resolved_account AND i.revoked_at IS NULL
    FOR SHARE;
  IF resolved_identity IS NULL THEN
    RETURN QUERY SELECT 'access_denied'::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:eligibility:' || resolved_account::text, 0));
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:policy:' || resolved_account::text, 0));
  PERFORM set_config('resume_studio.account_id', resolved_account::text, true);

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
    RETURN QUERY SELECT 'unavailable'::text,
      resolved_account, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO bundle_record
    FROM public.policy_bundle_snapshots b
    WHERE b.publication_id = active_record.publication_id AND b.environment = bound_environment;
  IF FOUND THEN
    bundle_snapshot := jsonb_build_object(
      'publicationId', bundle_record.publication_id,
      'environment', bundle_record.environment::text,
      'catalogId', bundle_record.catalog_id,
      'sectionVersion', bundle_record.section_version,
      'contractualVersion', bundle_record.contractual_version,
      'materialVersion', bundle_record.material_version,
      'bundleDigestSha256', bundle_record.bundle_digest_sha256,
      'noticeVersion', bundle_record.notice_version,
      'noticeDigestSha256', bundle_record.notice_digest_sha256,
      'legalPolicy', bundle_record.legal_policy
    );
  END IF;

  snapshot := jsonb_build_object(
    'environment', bound_environment::text,
    'schemaVersion', active_record.schema_version,
    'policies', active_record.settings,
    'source', jsonb_build_object(
      'kind', 'published',
      'publication', jsonb_build_object('id', active_record.publication_id, 'version', active_record.publication_version),
      'settings', jsonb_build_object('id', active_record.settings_id, 'version', active_record.settings_version),
      'catalog', jsonb_build_object('id', active_record.catalog_id, 'version', active_record.catalog_version)
    )
  );

  identity_qualification_id := CASE
    WHEN jsonb_typeof(active_record.settings->'identity') = 'object'
      AND jsonb_typeof(active_record.settings->'identity'->'qualification') = 'string'
    THEN active_record.settings->'identity'->>'qualification'
    ELSE NULL
  END;
  legal_qual_id := CASE
    WHEN jsonb_typeof(active_record.settings->'legal') = 'object'
      AND jsonb_typeof(active_record.settings->'legal'->'qualification') = 'string'
    THEN active_record.settings->'legal'->>'qualification'
    ELSE NULL
  END;
  SELECT COALESCE(array_agg(DISTINCT m->>'qualification'), ARRAY[]::text[])
    INTO eligibility_qual_ids
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(active_record.settings->'eligibility') = 'object'
            AND jsonb_typeof(active_record.settings->'eligibility'->'markets') = 'array'
           THEN active_record.settings->'eligibility'->'markets'
           ELSE '[]'::jsonb
      END
    ) m
    WHERE jsonb_typeof(m) = 'object' AND jsonb_typeof(m->'qualification') = 'string';

  -- #6 Lock all referenced qualification rows across identity, eligibility and legal in sorted ID order.
  FOR qual_id IN
    SELECT candidate FROM (
      SELECT identity_qualification_id AS candidate WHERE identity_qualification_id IS NOT NULL
      UNION
      SELECT legal_qual_id AS candidate WHERE legal_qual_id IS NOT NULL
      UNION
      SELECT unnest(eligibility_qual_ids) AS candidate
    ) candidates
    WHERE candidate IS NOT NULL
    ORDER BY candidate
  LOOP
    SELECT q.evidence INTO qual_evidence
      FROM public.identity_qualifications q
      WHERE q.environment = bound_environment AND q.deployment_id = bound_deployment
        AND q.id = qual_id
      FOR SHARE;
    IF FOUND THEN
      IF qual_id = identity_qualification_id THEN
        identity_evidence := qual_evidence;
      END IF;
      IF qual_id = legal_qual_id THEN
        legal_evidence := qual_evidence;
      END IF;
      IF qual_id = ANY(eligibility_qual_ids) THEN
        eligibility_evidences := eligibility_evidences || jsonb_build_array(qual_evidence);
      END IF;
    END IF;
  END LOOP;

  now_ms := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
  IF policy_access.is_identity_qualified(
       bound_environment, bound_issuer, bound_provider_max_session_age_ms,
       bound_provider_activity_qualified, bound_provider_token_lifetime_ms,
       snapshot, identity_evidence, now_ms
     ) IS NOT TRUE
  THEN
    RETURN QUERY SELECT 'unavailable'::text,
      resolved_account, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  -- Evaluate current market eligibility inside the same transaction.
  SELECT e.* INTO latest_elig
    FROM public.eligibility_events e
    WHERE e.account_id = resolved_account
    ORDER BY e.account_revision DESC
    LIMIT 1;
  has_latest_elig := FOUND;

  eligibility_section := snapshot->'policies'->'eligibility';
  IF eligibility_section IS NULL
    OR jsonb_typeof(eligibility_section) IS DISTINCT FROM 'object'
    OR NOT (eligibility_section ?& ARRAY['schemaVersion', 'version', 'environment', 'evidenceClass', 'defaultDecision', 'markets'])
    OR (SELECT count(*) FROM jsonb_object_keys(eligibility_section)) <> 6
    OR eligibility_section->'schemaVersion' IS DISTINCT FROM '1'::jsonb
    OR eligibility_section->>'environment' IS DISTINCT FROM bound_environment::text
    OR (eligibility_section->>'version') IS NULL
    OR (eligibility_section->>'version') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR eligibility_section->>'evidenceClass' IS DISTINCT FROM 'self-attestation'
    OR eligibility_section->>'defaultDecision' IS DISTINCT FROM 'denied'
    OR jsonb_typeof(eligibility_section->'markets') IS DISTINCT FROM 'array'
    OR jsonb_array_length(eligibility_section->'markets') < 1
    OR jsonb_array_length(eligibility_section->'markets') > 64
  THEN
    RETURN QUERY SELECT 'unavailable'::text,
      resolved_account, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  FOR market_elem IN SELECT value FROM jsonb_array_elements(eligibility_section->'markets')
  LOOP
    IF market_elem IS NULL
      OR jsonb_typeof(market_elem) IS DISTINCT FROM 'object'
      OR NOT (market_elem ?& ARRAY['code', 'policyVersion', 'minimumAgeYears', 'statement', 'qualification'])
      OR (SELECT count(*) FROM jsonb_object_keys(market_elem)) <> 5
      OR (market_elem->>'code') IS NULL
      OR char_length(market_elem->>'code') NOT BETWEEN 2 AND 32
      OR (market_elem->>'code') !~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'
      OR (market_elem->>'code') = ANY(seen_markets)
      OR (market_elem->>'policyVersion') IS NULL
      OR (market_elem->>'policyVersion') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
      OR jsonb_typeof(market_elem->'minimumAgeYears') IS DISTINCT FROM 'number'
      OR (market_elem->>'minimumAgeYears') IS NULL
      OR (market_elem->>'minimumAgeYears') !~ '^[0-9]{1,3}$'
      OR (market_elem->>'minimumAgeYears')::integer < 18
      OR (market_elem->>'minimumAgeYears')::integer > 120
      OR (market_elem->>'qualification') IS NULL
      OR (market_elem->>'qualification') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    THEN
      RETURN QUERY SELECT 'unavailable'::text,
        resolved_account, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
        NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
        NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
      RETURN;
    END IF;
    stmt_obj := market_elem->'statement';
    IF stmt_obj IS NULL
      OR jsonb_typeof(stmt_obj) IS DISTINCT FROM 'object'
      OR NOT (stmt_obj ?& ARRAY['version', 'text'])
      OR (SELECT count(*) FROM jsonb_object_keys(stmt_obj)) <> 2
      OR (stmt_obj->>'version') IS NULL
      OR (stmt_obj->>'version') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
      OR jsonb_typeof(stmt_obj->'text') IS DISTINCT FROM 'string'
    THEN
      RETURN QUERY SELECT 'unavailable'::text,
        resolved_account, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
        NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
        NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
      RETURN;
    END IF;
    stmt_text := stmt_obj->>'text';
    IF stmt_text IS NULL
      OR btrim(stmt_text) = '' OR octet_length(stmt_text) > 8192
      OR stmt_text ~ '[<>]'
      OR stmt_text ~ E'[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]'
    THEN
      RETURN QUERY SELECT 'unavailable'::text,
        resolved_account, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
        NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
        NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
      RETURN;
    END IF;
    seen_markets := array_append(seen_markets, market_elem->>'code');

    IF eligibility_access.is_market_qualified(bound_environment, market_elem, eligibility_evidences, now_ms) IS TRUE THEN
      qualified_count := qualified_count + 1;
      IF market_elem->>'code' = requested_market THEN
        requested_market_elem := market_elem;
        requested_market_qualified := true;
      END IF;
      IF has_latest_elig AND latest_elig.decision = 'attested' AND market_elem->>'code' = latest_elig.market THEN
        attested_market_elem := market_elem;
        attested_market_qualified := true;
      END IF;
    ELSE
      IF market_elem->>'code' = requested_market THEN
        requested_market_elem := market_elem;
        requested_market_qualified := false;
      END IF;
      IF has_latest_elig AND latest_elig.decision = 'attested' AND market_elem->>'code' = latest_elig.market THEN
        attested_market_elem := market_elem;
        attested_market_qualified := false;
      END IF;
    END IF;
  END LOOP;

  IF qualified_count = 0 THEN
    IF has_latest_elig AND latest_elig.decision = 'attested' AND attested_market_elem IS NOT NULL THEN
      RETURN QUERY SELECT 'market_unavailable'::text,
        resolved_account, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
        NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
        NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    ELSE
      RETURN QUERY SELECT 'unavailable'::text,
        resolved_account, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
        NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
        NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    END IF;
    RETURN;
  END IF;

  IF NOT has_latest_elig OR latest_elig.decision IS DISTINCT FROM 'attested' OR latest_elig.market IS NULL THEN
    RETURN QUERY SELECT 'eligibility_required'::text,
      resolved_account, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF requested_market_qualified IS NOT TRUE OR requested_market_elem IS NULL
    OR attested_market_qualified IS NOT TRUE OR attested_market_elem IS NULL
    OR latest_elig.market IS DISTINCT FROM requested_market
  THEN
    RETURN QUERY SELECT 'market_unavailable'::text,
      resolved_account, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF latest_elig.evidence_class IS DISTINCT FROM 'self-attestation'
    OR latest_elig.policy_version IS DISTINCT FROM (requested_market_elem->>'policyVersion')
    OR latest_elig.statement_version IS DISTINCT FROM (requested_market_elem->'statement'->>'version')
    OR latest_elig.qualification_id IS DISTINCT FROM (requested_market_elem->>'qualification')
    OR latest_elig.publication_id IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM public.config_publications cp
      WHERE cp.id = latest_elig.publication_id AND cp.environment = bound_environment
    )
  THEN
    RETURN QUERY SELECT 'eligibility_required'::text,
      resolved_account, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  -- Evaluate current legal policy qualification, scope, and candidate acceptance.
  IF policy_access.is_legal_snapshot_valid(
       bound_environment, snapshot, legal_evidence, bundle_snapshot, now_ms
     ) IS NOT TRUE
  THEN
    RETURN QUERY SELECT 'policy_unavailable'::text,
      resolved_account, latest_elig.id, latest_elig.publication_id, latest_elig.policy_version,
      latest_elig.statement_version, latest_elig.qualification_id,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  legal_section := snapshot->'policies'->'legal';
  contractual_obj := legal_section->'contractual';
  notice_obj := legal_section->'notice';
  linked_notice := contractual_obj->'linkedPrivacyNotice';

  IF policy_access.scope_allows(
       contractual_obj->'acceptanceScope'->'marketScope', 'all-qualified', 'markets', requested_market
     ) IS NOT TRUE
     OR policy_access.scope_allows(
       contractual_obj->'acceptanceScope'->'offerScope', 'all-active', 'offerIds', requested_offer_id
     ) IS NOT TRUE
  THEN
    RETURN QUERY SELECT 'scope_unavailable'::text,
      resolved_account, latest_elig.id, latest_elig.publication_id, latest_elig.policy_version,
      latest_elig.statement_version, latest_elig.qualification_id,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT p.* INTO latest_policy
    FROM public.policy_acceptance_events p
    WHERE p.account_id = resolved_account
    ORDER BY p.account_revision DESC
    LIMIT 1;
  has_latest_policy := FOUND;

  IF NOT has_latest_policy OR latest_policy.decision IS DISTINCT FROM 'accepted' THEN
    RETURN QUERY SELECT 'acceptance_required'::text,
      resolved_account, latest_elig.id, latest_elig.publication_id, latest_elig.policy_version,
      latest_elig.statement_version, latest_elig.qualification_id,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF latest_policy.material_version IS DISTINCT FROM (contractual_obj->>'materialVersion') THEN
    RETURN QUERY SELECT 'stale_policy'::text,
      resolved_account, latest_elig.id, latest_elig.publication_id, latest_elig.policy_version,
      latest_elig.statement_version, latest_elig.qualification_id,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF jsonb_typeof(linked_notice) = 'object' AND (
    latest_policy.notice_document_version IS DISTINCT FROM (notice_obj->>'documentVersion')
    OR latest_policy.notice_digest_sha256 IS DISTINCT FROM (notice_obj->>'digestSha256')
  ) THEN
    RETURN QUERY SELECT 'stale_policy'::text,
      resolved_account, latest_elig.id, latest_elig.publication_id, latest_elig.policy_version,
      latest_elig.statement_version, latest_elig.qualification_id,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF (latest_policy.accepted_market IS NOT NULL AND latest_policy.accepted_market IS DISTINCT FROM requested_market)
    OR policy_access.scope_allows(latest_policy.market_scope, 'all-qualified', 'markets', requested_market) IS NOT TRUE
    OR (latest_policy.accepted_offer_id IS NOT NULL AND latest_policy.accepted_offer_id IS DISTINCT FROM requested_offer_id)
    OR policy_access.scope_allows(latest_policy.offer_scope, 'all-active', 'offerIds', requested_offer_id) IS NOT TRUE
  THEN
    RETURN QUERY SELECT 'scope_mismatch'::text,
      resolved_account, latest_elig.id, latest_elig.publication_id, latest_elig.policy_version,
      latest_elig.statement_version, latest_elig.qualification_id,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.policy_bundle_snapshots b
    WHERE b.publication_id = latest_policy.publication_id
      AND b.environment = bound_environment
      AND b.catalog_id = latest_policy.catalog_id
      AND b.contractual_version = latest_policy.contractual_version
      AND b.material_version = latest_policy.material_version
      AND b.bundle_digest_sha256 = latest_policy.bundle_digest_sha256
  ) THEN
    RETURN QUERY SELECT 'policy_unavailable'::text,
      resolved_account, latest_elig.id, latest_elig.publication_id, latest_elig.policy_version,
      latest_elig.statement_version, latest_elig.qualification_id,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  RETURN QUERY SELECT 'admitted'::text,
    resolved_account,
    latest_elig.id,
    latest_elig.publication_id,
    latest_elig.policy_version,
    latest_elig.statement_version,
    latest_elig.qualification_id,
    latest_policy.id,
    latest_policy.publication_id,
    latest_policy.catalog_id,
    latest_policy.contractual_version,
    latest_policy.material_version,
    latest_policy.bundle_digest_sha256,
    latest_policy.document_versions,
    latest_policy.notice_document_version,
    latest_policy.notice_digest_sha256,
    latest_policy.qualification_id,
    latest_policy.occurred_at;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION policy_access.verify_purchase_admission(
  public.governance_environment, text, text, bigint, boolean, bigint, text, text, text
) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION policy_access.verify_purchase_admission(
  public.governance_environment, text, text, bigint, boolean, bigint, text, text, text
) TO resume_policy_runtime;
--> statement-breakpoint
CREATE FUNCTION eligibility_access.append_eligibility(
  bound_environment public.governance_environment,
  bound_deployment text,
  bound_issuer text,
  bound_provider_max_session_age_ms bigint,
  bound_provider_activity_qualified boolean,
  bound_provider_token_lifetime_ms bigint,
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
  IF requested_decision IS NULL OR requested_decision NOT IN ('attested', 'revoked') THEN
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
  IF scope_outcome IS DISTINCT FROM 'verified' OR scoped_account IS NULL THEN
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
    IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development') THEN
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

    IF policy_access.is_identity_qualified(
         bound_environment, bound_issuer, bound_provider_max_session_age_ms,
         bound_provider_activity_qualified, bound_provider_token_lifetime_ms,
         snapshot, identity_qualification, now_ms
       ) IS NOT TRUE
    THEN
      RETURN QUERY SELECT 'unavailable'::text,
        NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text,
        NULL::uuid, NULL::text, NULL::text, NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;

    eligibility_section := snapshot->'policies'->'eligibility';
    IF eligibility_section IS NULL
      OR jsonb_typeof(eligibility_section) IS DISTINCT FROM 'object'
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
      IF market_elem IS NULL
        OR jsonb_typeof(market_elem) IS DISTINCT FROM 'object'
        OR NOT (market_elem ?& ARRAY['code', 'policyVersion', 'minimumAgeYears', 'statement', 'qualification'])
        OR (SELECT count(*) FROM jsonb_object_keys(market_elem)) <> 5
        OR market_elem->>'code' IS NULL
        OR char_length(market_elem->>'code') NOT BETWEEN 2 AND 32
        OR (market_elem->>'code') !~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'
        OR (market_elem->>'code') = ANY(seen_markets)
        OR market_elem->>'policyVersion' IS NULL
        OR (market_elem->>'policyVersion') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
        OR jsonb_typeof(market_elem->'minimumAgeYears') IS DISTINCT FROM 'number'
        OR (market_elem->>'minimumAgeYears') IS NULL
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
      IF stmt_obj IS NULL
        OR jsonb_typeof(stmt_obj) IS DISTINCT FROM 'object'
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
      IF stmt_text IS NULL OR btrim(stmt_text) = '' OR octet_length(stmt_text) > 8192
        OR stmt_text ~ '[<>]'
        OR stmt_text ~ E'[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]'
      THEN
        RETURN QUERY SELECT 'unavailable'::text,
          NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text,
          NULL::uuid, NULL::text, NULL::text, NULL::integer, NULL::timestamptz;
        RETURN;
      END IF;
      seen_markets := array_append(seen_markets, market_elem->>'code');
      IF eligibility_access.is_market_qualified(bound_environment, market_elem, eligibility_quals, now_ms) IS TRUE THEN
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
    IF requested_market IS NULL OR target_market IS NULL OR target_qualified IS NOT TRUE THEN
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
  public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, text, text, uuid, text
) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION eligibility_access.append_eligibility(
  public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, text, text, uuid, text
) TO resume_eligibility_runtime;
--> statement-breakpoint
CREATE FUNCTION privacy_access.append_consent(
  bound_environment public.governance_environment,
  bound_deployment text,
  bound_issuer text,
  bound_provider_max_session_age_ms bigint,
  bound_provider_activity_qualified boolean,
  bound_provider_token_lifetime_ms bigint,
  bound_subject text,
  requested_purpose text,
  requested_decision text,
  granted_policy_version text,
  p_request_id uuid,
  p_request_digest text
) RETURNS TABLE(status text, event_id uuid, decision text, policy_version text,
  account_revision integer, occurred_at timestamp with time zone)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  scope_outcome text;
  scoped_account uuid;
  existing public.consent_events%ROWTYPE;
  latest_id uuid;
  latest_revision integer;
  inserted public.consent_events%ROWTYPE;
  context_account text;
  active_payload jsonb;
  snapshot jsonb;
  privacy_section jsonb;
  privacy_notice jsonb;
  privacy_purposes jsonb;
  analytics jsonb;
  notice_text text;
  notice_version text;
  active_version text;
  privacy_qualification jsonb;
  identity_qualification jsonb;
  now_ms bigint;
  priv_expires_at_ms bigint;
BEGIN
  IF p_request_id IS NULL OR p_request_digest IS NULL OR p_request_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid consent request digest' USING ERRCODE = '23514';
  END IF;
  IF requested_purpose IS DISTINCT FROM 'optional-analytics'
    OR requested_decision IS NULL
    OR requested_decision NOT IN ('granted', 'withdrawn')
  THEN
    RAISE EXCEPTION 'Invalid consent request' USING ERRCODE = '23514';
  END IF;
  SELECT s.outcome, s.account_id INTO scope_outcome, scoped_account
    FROM privacy_access.scope_consent_account(
      bound_environment, bound_issuer, bound_subject, true
    ) s;
  IF scope_outcome IS DISTINCT FROM 'verified' OR scoped_account IS NULL THEN
    RETURN QUERY SELECT COALESCE(scope_outcome, 'access_denied'),
      NULL::uuid, requested_decision, NULL::text, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  context_account := nullif(current_setting('resume_studio.account_id', true), '');
  IF context_account IS NULL OR context_account <> scoped_account::text THEN
    RETURN QUERY SELECT 'access_denied'::text,
      NULL::uuid, requested_decision, NULL::text, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  SELECT e.* INTO existing FROM public.consent_events e
    WHERE e.account_id = scoped_account AND e.purpose = requested_purpose AND e.request_id = p_request_id
    FOR SHARE;
  IF FOUND THEN
    IF existing.request_digest = p_request_digest THEN
      RETURN QUERY SELECT 'replayed'::text, existing.id, existing.decision, existing.policy_version,
        existing.account_revision, existing.occurred_at;
    ELSE
      RETURN QUERY SELECT 'idempotency_conflict'::text, NULL::uuid, NULL::text, NULL::text,
        NULL::integer, NULL::timestamptz;
    END IF;
    RETURN;
  END IF;
  IF requested_decision = 'granted' THEN
    IF bound_environment IS NULL OR bound_environment NOT IN ('test', 'development') THEN
      RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::text, NULL::text,
        NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;
    IF granted_policy_version IS NULL OR granted_policy_version !~ '^[a-z0-9][a-z0-9.-]{0,63}$' THEN
      RETURN QUERY SELECT 'stale_policy'::text, NULL::uuid, NULL::text, NULL::text,
        NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;
    active_payload := privacy_access.active_privacy_snapshot(bound_environment, bound_deployment);
    IF active_payload IS NULL THEN
      RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::text, NULL::text,
        NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;
    snapshot := active_payload->'snapshot';
    identity_qualification := active_payload->'identityQualification';
    privacy_qualification := active_payload->'privacyQualification';
    now_ms := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;

    IF policy_access.is_identity_qualified(
         bound_environment, bound_issuer, bound_provider_max_session_age_ms,
         bound_provider_activity_qualified, bound_provider_token_lifetime_ms,
         snapshot, identity_qualification, now_ms
       ) IS NOT TRUE
    THEN
      RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::text, NULL::text,
        NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;

    privacy_section := snapshot->'policies'->'privacy';
    IF privacy_section IS NULL
      OR jsonb_typeof(privacy_section) IS DISTINCT FROM 'object'
      OR NOT (privacy_section ?& ARRAY['schemaVersion', 'version', 'environment', 'notice', 'purposes'])
      OR (SELECT count(*) FROM jsonb_object_keys(privacy_section)) <> 5
      OR privacy_section->'schemaVersion' IS DISTINCT FROM '1'::jsonb
      OR privacy_section->>'environment' IS DISTINCT FROM bound_environment::text
      OR privacy_section->>'version' IS NULL
      OR privacy_section->>'version' !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    THEN
      RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::text, NULL::text,
        NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;
    active_version := privacy_section->>'version';
    privacy_notice := privacy_section->'notice';
    IF privacy_notice IS NULL
      OR jsonb_typeof(privacy_notice) IS DISTINCT FROM 'object'
      OR NOT (privacy_notice ?& ARRAY['version', 'text'])
      OR (SELECT count(*) FROM jsonb_object_keys(privacy_notice)) <> 2
      OR privacy_notice->>'version' IS NULL
      OR privacy_notice->>'version' !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
      OR jsonb_typeof(privacy_notice->'text') IS DISTINCT FROM 'string'
    THEN
      RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::text, NULL::text,
        NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;
    notice_version := privacy_notice->>'version';
    notice_text := privacy_notice->>'text';
    IF notice_text IS NULL OR btrim(notice_text) = '' OR octet_length(notice_text) > 16384
      OR notice_text ~ '[<>]'
      OR notice_text ~ E'[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]'
    THEN
      RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::text, NULL::text,
        NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;
    privacy_purposes := privacy_section->'purposes';
    IF privacy_purposes IS NULL
      OR jsonb_typeof(privacy_purposes) IS DISTINCT FROM 'object'
      OR NOT (privacy_purposes ? 'optional-analytics')
      OR (SELECT count(*) FROM jsonb_object_keys(privacy_purposes)) <> 1
    THEN
      RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::text, NULL::text,
        NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;
    analytics := privacy_purposes->'optional-analytics';
    IF analytics IS NULL
      OR jsonb_typeof(analytics) IS DISTINCT FROM 'object'
      OR NOT (analytics ?& ARRAY['consent', 'defaultDecision', 'withdrawal', 'noticeVersion'])
      OR (SELECT count(*) FROM jsonb_object_keys(analytics)) <> 4
      OR analytics->>'consent' IS DISTINCT FROM 'explicit-opt-in'
      OR analytics->>'defaultDecision' IS DISTINCT FROM 'denied'
      OR analytics->>'withdrawal' IS DISTINCT FROM 'immediate'
      OR analytics->>'noticeVersion' IS DISTINCT FROM notice_version
    THEN
      RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::text, NULL::text,
        NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;

    IF privacy_qualification IS NULL
      OR jsonb_typeof(privacy_qualification) IS DISTINCT FROM 'object'
      OR NOT (privacy_qualification ?& ARRAY['kind', 'id', 'environment', 'status', 'source'])
      OR EXISTS (
        SELECT FROM jsonb_object_keys(privacy_qualification) k
        WHERE k NOT IN ('kind', 'id', 'environment', 'status', 'expiresAtMs', 'source')
      )
      OR privacy_qualification->>'kind' IS DISTINCT FROM 'privacy-controls'
      OR privacy_qualification->>'id' IS DISTINCT FROM 'privacy-controls.1'
      OR privacy_qualification->>'environment' IS DISTINCT FROM bound_environment::text
      OR privacy_qualification->>'status' IS DISTINCT FROM 'current'
      OR privacy_qualification->>'source' IS DISTINCT FROM 'local-publication'
    THEN
      RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::text, NULL::text,
        NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;

    IF privacy_qualification ? 'expiresAtMs' THEN
      IF jsonb_typeof(privacy_qualification->'expiresAtMs') IS DISTINCT FROM 'number'
        OR (privacy_qualification->>'expiresAtMs') IS NULL
        OR (privacy_qualification->>'expiresAtMs') !~ '^[1-9][0-9]{0,18}$'
      THEN
        RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::text, NULL::text,
          NULL::integer, NULL::timestamptz;
        RETURN;
      END IF;
      IF (privacy_qualification->>'expiresAtMs')::numeric > 9223372036854775807::numeric THEN
        RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::text, NULL::text,
          NULL::integer, NULL::timestamptz;
        RETURN;
      END IF;
      priv_expires_at_ms := (privacy_qualification->>'expiresAtMs')::bigint;
      IF priv_expires_at_ms <= now_ms THEN
        RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::text, NULL::text,
          NULL::integer, NULL::timestamptz;
        RETURN;
      END IF;
    END IF;

    IF active_version IS DISTINCT FROM granted_policy_version THEN
      RETURN QUERY SELECT 'stale_policy'::text, NULL::uuid, NULL::text, NULL::text,
        NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;
  ELSE
    IF granted_policy_version IS NOT NULL THEN
      RAISE EXCEPTION 'Withdrawal cannot carry a policy version' USING ERRCODE = '23514';
    END IF;
  END IF;
  SELECT e.id, e.account_revision INTO latest_id, latest_revision
    FROM public.consent_events e
    WHERE e.account_id = scoped_account AND e.purpose = requested_purpose
    ORDER BY e.account_revision DESC
    LIMIT 1;
  INSERT INTO public.consent_events (
    account_id, purpose, decision, policy_version, request_id, request_digest,
    account_revision, prior_event_id
  ) VALUES (
    scoped_account, requested_purpose, requested_decision,
    CASE WHEN requested_decision = 'granted' THEN active_version ELSE NULL END,
    p_request_id, p_request_digest, COALESCE(latest_revision, 0) + 1, latest_id
  ) RETURNING * INTO inserted;
  RETURN QUERY SELECT 'recorded'::text, inserted.id, inserted.decision, inserted.policy_version,
    inserted.account_revision, inserted.occurred_at;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION privacy_access.append_consent(
  public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, text, uuid, text
) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION privacy_access.append_consent(
  public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, text, uuid, text
) TO resume_privacy_runtime;
