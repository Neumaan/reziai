DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'resume_privacy_runtime') THEN
    CREATE ROLE resume_privacy_runtime NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint
CREATE TABLE public.consent_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  account_id uuid NOT NULL,
  purpose text NOT NULL,
  decision text NOT NULL,
  policy_version text,
  request_id uuid NOT NULL,
  request_digest text NOT NULL,
  account_revision integer NOT NULL,
  prior_event_id uuid,
  occurred_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT consent_events_account_fk FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE no action ON UPDATE no action,
  CONSTRAINT consent_events_purpose_check CHECK (purpose = 'optional-analytics'),
  CONSTRAINT consent_events_decision_check CHECK (decision IN ('granted', 'withdrawn')),
  CONSTRAINT consent_events_policy_version_shape CHECK (
    (decision = 'granted' AND policy_version IS NOT NULL AND policy_version ~ '^[a-z0-9][a-z0-9.-]{0,63}$') OR
    (decision = 'withdrawn' AND policy_version IS NULL)
  ),
  CONSTRAINT consent_events_request_digest_shape CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT consent_events_account_revision_positive CHECK (account_revision > 0),
  CONSTRAINT consent_events_prior_shape CHECK ((account_revision = 1) = (prior_event_id IS NULL)),
  CONSTRAINT consent_events_request_unique UNIQUE (account_id, purpose, request_id),
  CONSTRAINT consent_events_revision_unique UNIQUE (account_id, purpose, account_revision),
  CONSTRAINT consent_events_chain_unique UNIQUE (account_id, purpose, id),
  CONSTRAINT consent_events_prior_fk FOREIGN KEY (account_id, purpose, prior_event_id)
    REFERENCES public.consent_events(account_id, purpose, id) ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
CREATE SCHEMA privacy_access;
--> statement-breakpoint
REVOKE ALL ON SCHEMA privacy_access FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA privacy_access TO resume_privacy_runtime;
--> statement-breakpoint
ALTER TABLE public.consent_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY privacy_consent_account ON public.consent_events FOR ALL TO resume_privacy_runtime
  USING (account_id = nullif(current_setting('resume_studio.account_id', true), '')::uuid)
  WITH CHECK (account_id = nullif(current_setting('resume_studio.account_id', true), '')::uuid);
--> statement-breakpoint
REVOKE ALL ON TABLE public.consent_events FROM PUBLIC, resume_privacy_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE public.consent_events TO resume_privacy_runtime;
--> statement-breakpoint
CREATE FUNCTION privacy_access.scope_consent_account(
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
  IF exclusive_lock THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('resume-studio:privacy:consent:' || resolved_account::text, 0));
  ELSE
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('resume-studio:privacy:consent:' || resolved_account::text, 0));
  END IF;
  PERFORM set_config('resume_studio.account_id', resolved_account::text, true);
  RETURN QUERY SELECT 'verified'::text, resolved_account;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION privacy_access.scope_consent_account(public.governance_environment, text, text, boolean) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION privacy_access.scope_consent_account(public.governance_environment, text, text, boolean)
  TO resume_privacy_runtime;
--> statement-breakpoint
CREATE FUNCTION privacy_access.active_privacy_snapshot(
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
CREATE FUNCTION privacy_access.append_consent(
  bound_environment public.governance_environment,
  bound_deployment text,
  bound_issuer text,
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
BEGIN
  IF p_request_id IS NULL OR p_request_digest IS NULL OR p_request_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid consent request digest' USING ERRCODE = '23514';
  END IF;
  IF requested_purpose IS DISTINCT FROM 'optional-analytics' OR requested_decision NOT IN ('granted', 'withdrawn') THEN
    RAISE EXCEPTION 'Invalid consent request' USING ERRCODE = '23514';
  END IF;
  SELECT s.outcome, s.account_id INTO scope_outcome, scoped_account
    FROM privacy_access.scope_consent_account(
      bound_environment, bound_issuer, bound_subject, true
    ) s;
  IF scope_outcome <> 'verified' OR scoped_account IS NULL THEN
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
    IF jsonb_typeof(snapshot) IS DISTINCT FROM 'object'
      OR jsonb_typeof(snapshot->'policies') IS DISTINCT FROM 'object'
      OR snapshot->>'environment' IS DISTINCT FROM bound_environment::text
      OR snapshot->'schemaVersion' IS DISTINCT FROM '1'::jsonb
      OR jsonb_typeof(snapshot->'source') IS DISTINCT FROM 'object'
      OR snapshot->'source'->>'kind' IS DISTINCT FROM 'published'
    THEN
      RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::text, NULL::text,
        NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;
    privacy_section := snapshot->'policies'->'privacy';
    IF jsonb_typeof(privacy_section) IS DISTINCT FROM 'object'
      OR NOT (privacy_section ?& ARRAY['schemaVersion', 'version', 'environment', 'notice', 'purposes'])
      OR (SELECT count(*) FROM jsonb_object_keys(privacy_section)) <> 5
      OR privacy_section->>'schemaVersion' IS DISTINCT FROM '1'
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
    IF jsonb_typeof(privacy_notice) IS DISTINCT FROM 'object'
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
    IF btrim(notice_text) = '' OR octet_length(notice_text) > 16384
      OR notice_text ~ '[<>]'
      OR notice_text ~ E'[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]'
    THEN
      RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::text, NULL::text,
        NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;
    privacy_purposes := privacy_section->'purposes';
    IF jsonb_typeof(privacy_purposes) IS DISTINCT FROM 'object'
      OR NOT (privacy_purposes ? 'optional-analytics')
      OR (SELECT count(*) FROM jsonb_object_keys(privacy_purposes)) <> 1
    THEN
      RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::text, NULL::text,
        NULL::integer, NULL::timestamptz;
      RETURN;
    END IF;
    analytics := privacy_purposes->'optional-analytics';
    IF jsonb_typeof(analytics) IS DISTINCT FROM 'object'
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
    privacy_qualification := active_payload->'privacyQualification';
    identity_qualification := active_payload->'identityQualification';
    now_ms := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
    IF jsonb_typeof(snapshot->'policies'->'identity') IS DISTINCT FROM 'object'
      OR snapshot->'policies'->'identity'->>'qualification' IS NULL
      OR jsonb_typeof(identity_qualification) IS DISTINCT FROM 'object'
      OR jsonb_typeof(privacy_qualification) IS DISTINCT FROM 'object'
      OR EXISTS (
        SELECT FROM jsonb_object_keys(identity_qualification) k
        WHERE k NOT IN ('kind', 'id', 'environment', 'issuer', 'providerMaxSessionAgeMs',
          'providerActivityQualified', 'providerTokenLifetimeMs', 'inviteOnly', 'status', 'expiresAtMs', 'source')
      )
      OR EXISTS (
        SELECT FROM jsonb_object_keys(privacy_qualification) k
        WHERE k NOT IN ('kind', 'id', 'environment', 'status', 'expiresAtMs', 'source')
      )
      OR identity_qualification->>'kind' IS DISTINCT FROM 'identity-verification'
      OR identity_qualification->>'id' IS DISTINCT FROM snapshot->'policies'->'identity'->>'qualification'
      OR identity_qualification->>'environment' IS DISTINCT FROM bound_environment::text
      OR identity_qualification->>'status' IS DISTINCT FROM 'current'
      OR identity_qualification->>'source' IS DISTINCT FROM 'local-publication'
      OR jsonb_typeof(identity_qualification->'issuer') IS DISTINCT FROM 'string'
      OR jsonb_typeof(identity_qualification->'providerMaxSessionAgeMs') IS DISTINCT FROM 'number'
      OR jsonb_typeof(identity_qualification->'providerActivityQualified') IS DISTINCT FROM 'boolean'
      OR jsonb_typeof(identity_qualification->'providerTokenLifetimeMs') IS DISTINCT FROM 'number'
      OR jsonb_typeof(identity_qualification->'inviteOnly') IS DISTINCT FROM 'boolean'
      OR (identity_qualification ? 'expiresAtMs' AND (
        jsonb_typeof(identity_qualification->'expiresAtMs') <> 'number'
        OR (identity_qualification->>'expiresAtMs') !~ '^[0-9]{1,20}$'
        OR (identity_qualification->>'expiresAtMs')::bigint <= now_ms))
      OR privacy_qualification->>'kind' IS DISTINCT FROM 'privacy-controls'
      OR privacy_qualification->>'id' IS DISTINCT FROM 'privacy-controls.1'
      OR privacy_qualification->>'environment' IS DISTINCT FROM bound_environment::text
      OR privacy_qualification->>'status' IS DISTINCT FROM 'current'
      OR privacy_qualification->>'source' IS DISTINCT FROM 'local-publication'
      OR (privacy_qualification ? 'expiresAtMs' AND (
        jsonb_typeof(privacy_qualification->'expiresAtMs') <> 'number'
        OR (privacy_qualification->>'expiresAtMs') !~ '^[0-9]{1,20}$'
        OR (privacy_qualification->>'expiresAtMs')::bigint <= now_ms))
    THEN
      RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::text, NULL::text,
        NULL::integer, NULL::timestamptz;
      RETURN;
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
  public.governance_environment, text, text, text, text, text, text, uuid, text
) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION privacy_access.append_consent(
  public.governance_environment, text, text, text, text, text, text, uuid, text
) TO resume_privacy_runtime;
--> statement-breakpoint
CREATE FUNCTION privacy_access.guard_consent_append()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  prior_id uuid;
  prior_revision integer;
BEGIN
  SELECT e.id, e.account_revision INTO prior_id, prior_revision
    FROM public.consent_events e
    WHERE e.account_id = NEW.account_id AND e.purpose = NEW.purpose
    ORDER BY e.account_revision DESC
    LIMIT 1;
  IF prior_id IS NULL THEN
    IF NEW.account_revision <> 1 OR NEW.prior_event_id IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid initial consent event' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.account_revision <> prior_revision + 1 OR NEW.prior_event_id IS DISTINCT FROM prior_id THEN
    RAISE EXCEPTION 'Invalid consent revision chain' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION privacy_access.guard_consent_append() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER privacy_consent_append
BEFORE INSERT ON public.consent_events
FOR EACH ROW EXECUTE FUNCTION privacy_access.guard_consent_append();
--> statement-breakpoint
CREATE FUNCTION privacy_access.reject_consent_mutation()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Consent events are append-only' USING ERRCODE = '42501';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION privacy_access.reject_consent_mutation() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER privacy_consent_no_update_delete
BEFORE UPDATE OR DELETE ON public.consent_events
FOR EACH ROW EXECUTE FUNCTION privacy_access.reject_consent_mutation();
--> statement-breakpoint
CREATE TRIGGER privacy_consent_no_truncate
BEFORE TRUNCATE ON public.consent_events
FOR EACH STATEMENT EXECUTE FUNCTION privacy_access.reject_consent_mutation();
