CREATE TABLE "policy_acceptance_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"decision" text NOT NULL,
	"origin" text NOT NULL,
	"source_context" text,
	"section_version" text,
	"contractual_version" text,
	"material_version" text,
	"bundle_digest_sha256" text,
	"document_versions" jsonb,
	"notice_document_version" text,
	"notice_digest_sha256" text,
	"market_scope" jsonb,
	"offer_scope" jsonb,
	"accepted_market" text,
	"accepted_offer_id" text,
	"publication_id" uuid,
	"catalog_id" uuid,
	"qualification_id" text,
	"request_id" uuid,
	"request_digest" text,
	"account_revision" integer NOT NULL,
	"prior_event_id" uuid,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_acceptance_events_revision_unique" UNIQUE("account_id","account_revision"),
	CONSTRAINT "policy_acceptance_events_chain_unique" UNIQUE("account_id","id"),
	CONSTRAINT "policy_acceptance_events_decision_check" CHECK ("policy_acceptance_events"."decision" in ('accepted', 'invalidated')),
	CONSTRAINT "policy_acceptance_events_origin_check" CHECK ("policy_acceptance_events"."origin" in ('candidate', 'account-state')),
	CONSTRAINT "policy_acceptance_events_shape_check" CHECK ((
    "policy_acceptance_events"."decision" = 'accepted'
    AND "policy_acceptance_events"."origin" = 'candidate'
    AND "policy_acceptance_events"."source_context" in ('checkout_gate', 'settings', 'reacceptance_notice')
    AND "policy_acceptance_events"."section_version" IS NOT NULL AND "policy_acceptance_events"."section_version" ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND "policy_acceptance_events"."contractual_version" IS NOT NULL AND "policy_acceptance_events"."contractual_version" ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND "policy_acceptance_events"."material_version" IS NOT NULL AND "policy_acceptance_events"."material_version" ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND "policy_acceptance_events"."bundle_digest_sha256" IS NOT NULL AND "policy_acceptance_events"."bundle_digest_sha256" ~ '^[0-9a-f]{64}$'
    AND "policy_acceptance_events"."document_versions" IS NOT NULL AND jsonb_typeof("policy_acceptance_events"."document_versions") = 'object'
    AND ("policy_acceptance_events"."document_versions" ?& ARRAY['terms-of-service', 'refund-pass-terms'])
    AND ("policy_acceptance_events"."notice_document_version" IS NULL) = ("policy_acceptance_events"."notice_digest_sha256" IS NULL)
    AND ("policy_acceptance_events"."notice_document_version" IS NULL OR "policy_acceptance_events"."notice_document_version" ~ '^[a-z0-9][a-z0-9.-]{0,63}$')
    AND ("policy_acceptance_events"."notice_digest_sha256" IS NULL OR "policy_acceptance_events"."notice_digest_sha256" ~ '^[0-9a-f]{64}$')
    AND "policy_acceptance_events"."market_scope" IS NOT NULL AND jsonb_typeof("policy_acceptance_events"."market_scope") = 'object'
    AND "policy_acceptance_events"."offer_scope" IS NOT NULL AND jsonb_typeof("policy_acceptance_events"."offer_scope") = 'object'
    AND ("policy_acceptance_events"."accepted_market" IS NULL OR (char_length("policy_acceptance_events"."accepted_market") BETWEEN 2 AND 32 AND "policy_acceptance_events"."accepted_market" ~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'))
    AND ("policy_acceptance_events"."accepted_offer_id" IS NULL OR "policy_acceptance_events"."accepted_offer_id" ~ '^[a-z0-9][a-z0-9.-]{0,63}$')
    AND "policy_acceptance_events"."publication_id" IS NOT NULL
    AND "policy_acceptance_events"."catalog_id" IS NOT NULL
    AND "policy_acceptance_events"."qualification_id" IS NOT NULL AND "policy_acceptance_events"."qualification_id" ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND "policy_acceptance_events"."request_id" IS NOT NULL
    AND "policy_acceptance_events"."request_digest" IS NOT NULL AND "policy_acceptance_events"."request_digest" ~ '^[0-9a-f]{64}$'
  ) OR (
    "policy_acceptance_events"."decision" = 'invalidated'
    AND "policy_acceptance_events"."origin" = 'account-state'
    AND "policy_acceptance_events"."source_context" IS NULL
    AND "policy_acceptance_events"."section_version" IS NULL
    AND "policy_acceptance_events"."contractual_version" IS NULL
    AND "policy_acceptance_events"."material_version" IS NULL
    AND "policy_acceptance_events"."bundle_digest_sha256" IS NULL
    AND "policy_acceptance_events"."document_versions" IS NULL
    AND "policy_acceptance_events"."notice_document_version" IS NULL
    AND "policy_acceptance_events"."notice_digest_sha256" IS NULL
    AND "policy_acceptance_events"."market_scope" IS NULL
    AND "policy_acceptance_events"."offer_scope" IS NULL
    AND "policy_acceptance_events"."accepted_market" IS NULL
    AND "policy_acceptance_events"."accepted_offer_id" IS NULL
    AND "policy_acceptance_events"."publication_id" IS NULL
    AND "policy_acceptance_events"."catalog_id" IS NULL
    AND "policy_acceptance_events"."qualification_id" IS NULL
    AND "policy_acceptance_events"."request_id" IS NULL
    AND "policy_acceptance_events"."request_digest" IS NULL
  )),
	CONSTRAINT "policy_acceptance_events_account_revision_positive" CHECK ("policy_acceptance_events"."account_revision" > 0),
	CONSTRAINT "policy_acceptance_events_prior_shape" CHECK (("policy_acceptance_events"."account_revision" = 1) = ("policy_acceptance_events"."prior_event_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "policy_bundle_snapshots" (
	"publication_id" uuid PRIMARY KEY NOT NULL,
	"environment" "governance_environment" NOT NULL,
	"catalog_id" uuid NOT NULL,
	"section_version" text NOT NULL,
	"contractual_version" text NOT NULL,
	"material_version" text NOT NULL,
	"bundle_digest_sha256" text NOT NULL,
	"notice_version" text NOT NULL,
	"notice_digest_sha256" text NOT NULL,
	"legal_policy" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_bundle_snapshots_local_only" CHECK ("policy_bundle_snapshots"."environment" in ('test', 'development')),
	CONSTRAINT "policy_bundle_snapshots_shape_check" CHECK (
    "policy_bundle_snapshots"."section_version" ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND "policy_bundle_snapshots"."contractual_version" ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND "policy_bundle_snapshots"."material_version" ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND "policy_bundle_snapshots"."bundle_digest_sha256" ~ '^[0-9a-f]{64}$'
    AND "policy_bundle_snapshots"."notice_version" ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND "policy_bundle_snapshots"."notice_digest_sha256" ~ '^[0-9a-f]{64}$'
    AND jsonb_typeof("policy_bundle_snapshots"."legal_policy") = 'object'
  )
);
--> statement-breakpoint
ALTER TABLE "policy_acceptance_events" ADD CONSTRAINT "policy_acceptance_events_account_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_acceptance_events" ADD CONSTRAINT "policy_acceptance_events_publication_fk" FOREIGN KEY ("publication_id") REFERENCES "public"."config_publications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_acceptance_events" ADD CONSTRAINT "policy_acceptance_events_snapshot_fk" FOREIGN KEY ("publication_id") REFERENCES "public"."policy_bundle_snapshots"("publication_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_acceptance_events" ADD CONSTRAINT "policy_acceptance_events_catalog_fk" FOREIGN KEY ("catalog_id") REFERENCES "public"."catalog_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_acceptance_events" ADD CONSTRAINT "policy_acceptance_events_prior_fk" FOREIGN KEY ("account_id","prior_event_id") REFERENCES "public"."policy_acceptance_events"("account_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_bundle_snapshots" ADD CONSTRAINT "policy_bundle_snapshots_pub_fk" FOREIGN KEY ("environment","publication_id") REFERENCES "public"."config_publications"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_bundle_snapshots" ADD CONSTRAINT "policy_bundle_snapshots_catalog_fk" FOREIGN KEY ("environment","catalog_id") REFERENCES "public"."catalog_versions"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "policy_acceptance_events_request_unique" ON "policy_acceptance_events" USING btree ("account_id","request_id") WHERE "policy_acceptance_events"."request_id" is not null;--> statement-breakpoint
CREATE INDEX "policy_acceptance_events_prior_idx" ON "policy_acceptance_events" USING btree ("account_id","prior_event_id");--> statement-breakpoint
CREATE INDEX "policy_acceptance_events_publication_idx" ON "policy_acceptance_events" USING btree ("publication_id");--> statement-breakpoint
CREATE INDEX "policy_bundle_snapshots_contractual_idx" ON "policy_bundle_snapshots" USING btree ("environment","contractual_version");

--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'resume_policy_runtime') THEN
    CREATE ROLE resume_policy_runtime NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint
CREATE SCHEMA policy_access;
--> statement-breakpoint
REVOKE ALL ON SCHEMA policy_access FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA policy_access TO resume_policy_runtime;
--> statement-breakpoint
ALTER TABLE public.policy_acceptance_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY policy_acceptance_events_account ON public.policy_acceptance_events FOR ALL TO resume_policy_runtime
  USING (account_id = nullif(current_setting('resume_studio.account_id', true), '')::uuid)
  WITH CHECK (account_id = nullif(current_setting('resume_studio.account_id', true), '')::uuid);
--> statement-breakpoint
REVOKE ALL ON TABLE public.policy_bundle_snapshots FROM PUBLIC, resume_policy_runtime,
  resume_governance_runtime, resume_governance_bootstrap, resume_identity_runtime,
  resume_privacy_runtime, resume_eligibility_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE public.policy_bundle_snapshots TO resume_governance_runtime, resume_governance_bootstrap;
--> statement-breakpoint
REVOKE ALL ON TABLE public.policy_acceptance_events FROM PUBLIC, resume_policy_runtime,
  resume_governance_runtime, resume_governance_bootstrap, resume_identity_runtime,
  resume_privacy_runtime, resume_eligibility_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE public.policy_acceptance_events TO resume_policy_runtime;
--> statement-breakpoint
CREATE FUNCTION policy_access.scope_allows(
  scope jsonb,
  all_kind text,
  array_field text,
  requested_value text
) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN requested_value IS NULL OR jsonb_typeof(scope) IS DISTINCT FROM 'object' THEN false
    WHEN scope->>'kind' = all_kind THEN true
    WHEN scope->>'kind' = 'explicit' AND jsonb_typeof(scope->array_field) = 'array' THEN
      EXISTS (SELECT 1 FROM jsonb_array_elements_text(scope->array_field) elem WHERE elem = requested_value)
    ELSE false
  END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION policy_access.scope_allows(jsonb, text, text, text) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION policy_access.scope_policy_account(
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
  -- Lock ordering: (#1 optional shared configuration) -> #2 account/identity share -> #5 per-account policy.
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
CREATE FUNCTION policy_access.active_legal_snapshot(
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

  identity_qualification_id := active_record.settings->'identity'->>'qualification';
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
CREATE FUNCTION policy_access.is_identity_qualified(
  bound_environment public.governance_environment,
  snapshot jsonb,
  identity_qualification jsonb,
  now_ms bigint
) RETURNS boolean
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN jsonb_typeof(snapshot) = 'object'
    AND jsonb_typeof(snapshot->'policies') = 'object'
    AND snapshot->>'environment' = bound_environment::text
    AND snapshot->'schemaVersion' = '1'::jsonb
    AND jsonb_typeof(snapshot->'source') = 'object'
    AND snapshot->'source'->>'kind' = 'published'
    AND jsonb_typeof(snapshot->'source'->'publication') = 'object'
    AND (snapshot->'source'->'publication'->>'id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND jsonb_typeof(snapshot->'source'->'catalog') = 'object'
    AND (snapshot->'source'->'catalog'->>'id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND jsonb_typeof(snapshot->'policies'->'identity') = 'object'
    AND snapshot->'policies'->'identity'->>'qualification' IS NOT NULL
    AND jsonb_typeof(identity_qualification) = 'object'
    AND NOT EXISTS (
      SELECT FROM jsonb_object_keys(identity_qualification) k
      WHERE k NOT IN ('kind', 'id', 'environment', 'issuer', 'providerMaxSessionAgeMs',
        'providerActivityQualified', 'providerTokenLifetimeMs', 'inviteOnly', 'status', 'expiresAtMs', 'source')
    )
    AND identity_qualification->>'kind' = 'identity-verification'
    AND identity_qualification->>'id' = snapshot->'policies'->'identity'->>'qualification'
    AND identity_qualification->>'environment' = bound_environment::text
    AND identity_qualification->>'status' = 'current'
    AND identity_qualification->>'source' = 'local-publication'
    AND identity_qualification->'inviteOnly' = 'true'::jsonb
    AND (NOT (identity_qualification ? 'expiresAtMs') OR (
      jsonb_typeof(identity_qualification->'expiresAtMs') = 'number'
      AND (identity_qualification->>'expiresAtMs') ~ '^[0-9]{1,20}$'
      AND (identity_qualification->>'expiresAtMs')::bigint > now_ms
    ));
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION policy_access.is_identity_qualified(
  public.governance_environment, jsonb, jsonb, bigint
) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION policy_access.is_legal_snapshot_valid(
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
BEGIN
  IF bound_environment NOT IN ('test', 'development') THEN
    RETURN false;
  END IF;
  legal_section := snapshot->'policies'->'legal';
  IF jsonb_typeof(legal_section) IS DISTINCT FROM 'object'
    OR NOT (legal_section ?& ARRAY['schemaVersion', 'version', 'environment', 'qualification', 'notice', 'contractual'])
    OR (SELECT count(*) FROM jsonb_object_keys(legal_section)) <> 6
    OR legal_section->'schemaVersion' IS DISTINCT FROM '1'::jsonb
    OR legal_section->>'environment' IS DISTINCT FROM bound_environment::text
    OR (legal_section->>'version') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR (legal_section->>'qualification') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
  THEN
    RETURN false;
  END IF;

  notice_obj := legal_section->'notice';
  contractual_obj := legal_section->'contractual';
  IF jsonb_typeof(notice_obj) IS DISTINCT FROM 'object'
    OR NOT (notice_obj ?& ARRAY['version', 'documentVersion', 'title', 'summary', 'bodyPlainText', 'digestSha256', 'changeNotice'])
    OR (notice_obj->>'version') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR (notice_obj->>'documentVersion') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR (notice_obj->>'digestSha256') !~ '^[0-9a-f]{64}$'
  THEN
    RETURN false;
  END IF;

  IF jsonb_typeof(contractual_obj) IS DISTINCT FROM 'object'
    OR NOT (contractual_obj ?& ARRAY['version', 'materialVersion', 'bundleDigestSha256', 'acceptanceScope', 'linkedPrivacyNotice', 'documents', 'changeNotice'])
    OR (contractual_obj->>'version') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR (contractual_obj->>'materialVersion') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR (contractual_obj->>'bundleDigestSha256') !~ '^[0-9a-f]{64}$'
  THEN
    RETURN false;
  END IF;

  docs_obj := contractual_obj->'documents';
  IF jsonb_typeof(docs_obj) IS DISTINCT FROM 'object'
    OR NOT (docs_obj ?& ARRAY['terms-of-service', 'refund-pass-terms'])
    OR (SELECT count(*) FROM jsonb_object_keys(docs_obj)) <> 2
  THEN
    RETURN false;
  END IF;
  tos_doc := docs_obj->'terms-of-service';
  refund_doc := docs_obj->'refund-pass-terms';
  IF jsonb_typeof(tos_doc) IS DISTINCT FROM 'object'
    OR jsonb_typeof(refund_doc) IS DISTINCT FROM 'object'
    OR (tos_doc->>'version') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR (tos_doc->>'digestSha256') !~ '^[0-9a-f]{64}$'
    OR (refund_doc->>'version') !~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    OR (refund_doc->>'digestSha256') !~ '^[0-9a-f]{64}$'
  THEN
    RETURN false;
  END IF;

  change_notice := contractual_obj->'changeNotice';
  IF jsonb_typeof(change_notice) IS DISTINCT FROM 'object'
    OR jsonb_typeof(change_notice->'reacceptanceRequired') IS DISTINCT FROM 'boolean'
    OR change_notice->>'kind' NOT IN ('initial', 'clarification', 'material')
  THEN
    RETURN false;
  END IF;
  reacceptance_required := (change_notice->>'reacceptanceRequired')::boolean;
  IF reacceptance_required AND (contractual_obj->>'materialVersion') IS DISTINCT FROM (contractual_obj->>'version') THEN
    RETURN false;
  END IF;
  IF (change_notice->>'kind') IN ('initial', 'material') AND NOT reacceptance_required THEN
    RETURN false;
  END IF;

  -- Immutable bundle snapshot must exist and match active publication & legal section verbatim.
  IF jsonb_typeof(bundle_snapshot) IS DISTINCT FROM 'object'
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

  -- Validate current legal-policy-acceptance qualification binding.
  IF jsonb_typeof(legal_qualification) IS DISTINCT FROM 'object'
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
    OR (legal_qualification ? 'expiresAtMs' AND (
      jsonb_typeof(legal_qualification->'expiresAtMs') IS DISTINCT FROM 'number'
      OR (legal_qualification->>'expiresAtMs') !~ '^[0-9]{1,20}$'
      OR (legal_qualification->>'expiresAtMs')::bigint <= now_ms
    ))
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

  IF NOT reacceptance_required AND (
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
CREATE FUNCTION policy_access.append_acceptance(
  bound_environment public.governance_environment,
  bound_deployment text,
  bound_issuer text,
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

  SELECT s.outcome, s.account_id INTO scope_outcome, scoped_account
    FROM policy_access.scope_policy_account(
      bound_environment, bound_issuer, bound_subject, true, true
    ) s;
  IF scope_outcome <> 'verified' OR scoped_account IS NULL THEN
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

  IF NOT policy_access.is_identity_qualified(bound_environment, snapshot, identity_qualification, now_ms)
    OR NOT policy_access.is_legal_snapshot_valid(bound_environment, snapshot, legal_qualification, bundle_snapshot, now_ms)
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

  IF requested_market IS NOT NULL AND NOT policy_access.scope_allows(
    contractual_obj->'acceptanceScope'->'marketScope', 'all-qualified', 'markets', requested_market
  ) THEN
    RETURN QUERY SELECT 'scope_unavailable'::text,
      NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::jsonb, NULL::jsonb, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::text, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  IF requested_offer_id IS NOT NULL AND NOT policy_access.scope_allows(
    contractual_obj->'acceptanceScope'->'offerScope', 'all-active', 'offerIds', requested_offer_id
  ) THEN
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
  public.governance_environment, text, text, text, text, text, text, text, text, uuid, text
) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION policy_access.append_acceptance(
  public.governance_environment, text, text, text, text, text, text, text, text, uuid, text
) TO resume_policy_runtime;
--> statement-breakpoint
CREATE FUNCTION policy_access.verify_purchase_admission(
  bound_environment public.governance_environment,
  bound_deployment text,
  bound_issuer text,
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

  IF bound_environment NOT IN ('test', 'development') THEN
    RETURN QUERY SELECT 'unavailable'::text,
      resolved_account, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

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

  identity_qualification_id := active_record.settings->'identity'->>'qualification';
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
  IF NOT policy_access.is_identity_qualified(bound_environment, snapshot, identity_evidence, now_ms) THEN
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
  IF jsonb_typeof(eligibility_section) IS DISTINCT FROM 'object'
    OR NOT (eligibility_section ?& ARRAY['schemaVersion', 'version', 'environment', 'evidenceClass', 'defaultDecision', 'markets'])
    OR (SELECT count(*) FROM jsonb_object_keys(eligibility_section)) <> 6
    OR eligibility_section->'schemaVersion' IS DISTINCT FROM '1'::jsonb
    OR eligibility_section->>'environment' IS DISTINCT FROM bound_environment::text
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
    IF eligibility_access.is_market_qualified(bound_environment, market_elem, eligibility_evidences, now_ms) THEN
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

  IF NOT has_latest_elig OR latest_elig.decision <> 'attested' OR latest_elig.market IS NULL THEN
    RETURN QUERY SELECT 'eligibility_required'::text,
      resolved_account, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF NOT requested_market_qualified OR requested_market_elem IS NULL
    OR NOT attested_market_qualified OR attested_market_elem IS NULL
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
  THEN
    RETURN QUERY SELECT 'eligibility_required'::text,
      resolved_account, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text,
      NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  -- Evaluate current legal policy qualification, scope, and candidate acceptance.
  IF NOT policy_access.is_legal_snapshot_valid(bound_environment, snapshot, legal_evidence, bundle_snapshot, now_ms) THEN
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

  IF NOT policy_access.scope_allows(
       contractual_obj->'acceptanceScope'->'marketScope', 'all-qualified', 'markets', requested_market
     )
     OR NOT policy_access.scope_allows(
       contractual_obj->'acceptanceScope'->'offerScope', 'all-active', 'offerIds', requested_offer_id
     )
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

  IF NOT has_latest_policy OR latest_policy.decision <> 'accepted' THEN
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
    OR NOT policy_access.scope_allows(latest_policy.market_scope, 'all-qualified', 'markets', requested_market)
    OR (latest_policy.accepted_offer_id IS NOT NULL AND latest_policy.accepted_offer_id IS DISTINCT FROM requested_offer_id)
    OR NOT policy_access.scope_allows(latest_policy.offer_scope, 'all-active', 'offerIds', requested_offer_id)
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
    WHERE b.publication_id = latest_policy.publication_id AND b.environment = bound_environment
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
  public.governance_environment, text, text, text, text, text
) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION policy_access.verify_purchase_admission(
  public.governance_environment, text, text, text, text, text
) TO resume_policy_runtime;
--> statement-breakpoint
CREATE FUNCTION policy_access.guard_policy_acceptance_append()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  prior_id uuid;
  prior_revision integer;
BEGIN
  SELECT e.id, e.account_revision INTO prior_id, prior_revision
    FROM public.policy_acceptance_events e
    WHERE e.account_id = NEW.account_id
    ORDER BY e.account_revision DESC
    LIMIT 1;
  IF prior_id IS NULL THEN
    IF NEW.account_revision <> 1 OR NEW.prior_event_id IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid initial policy acceptance event' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.account_revision <> prior_revision + 1 OR NEW.prior_event_id IS DISTINCT FROM prior_id THEN
    RAISE EXCEPTION 'Invalid policy acceptance revision chain' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION policy_access.guard_policy_acceptance_append() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER policy_acceptance_events_append
BEFORE INSERT ON public.policy_acceptance_events
FOR EACH ROW EXECUTE FUNCTION policy_access.guard_policy_acceptance_append();
--> statement-breakpoint
CREATE FUNCTION policy_access.reject_policy_mutation()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Policy acceptance ledger and snapshots are append-only' USING ERRCODE = '42501';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION policy_access.reject_policy_mutation() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER policy_acceptance_events_no_update_delete
BEFORE UPDATE OR DELETE ON public.policy_acceptance_events
FOR EACH ROW EXECUTE FUNCTION policy_access.reject_policy_mutation();
--> statement-breakpoint
CREATE TRIGGER policy_acceptance_events_no_truncate
BEFORE TRUNCATE ON public.policy_acceptance_events
FOR EACH STATEMENT EXECUTE FUNCTION policy_access.reject_policy_mutation();
--> statement-breakpoint
CREATE TRIGGER policy_bundle_snapshots_no_update_delete
BEFORE UPDATE OR DELETE ON public.policy_bundle_snapshots
FOR EACH ROW EXECUTE FUNCTION policy_access.reject_policy_mutation();
--> statement-breakpoint
CREATE TRIGGER policy_bundle_snapshots_no_truncate
BEFORE TRUNCATE ON public.policy_bundle_snapshots
FOR EACH STATEMENT EXECUTE FUNCTION policy_access.reject_policy_mutation();
--> statement-breakpoint
CREATE FUNCTION policy_access.append_account_state_invalidation(target_account uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  latest_id uuid;
  latest_revision integer;
  latest_decision text;
BEGIN
  IF target_account IS NULL THEN
    RETURN;
  END IF;
  -- Follows #2 (accounts / auth_identities lock) -> #5 (policy exclusive lock); never takes #1.
  PERFORM pg_advisory_xact_lock(hashtextextended('resume-studio:policy:' || target_account::text, 0));
  SELECT e.id, e.account_revision, e.decision INTO latest_id, latest_revision, latest_decision
    FROM public.policy_acceptance_events e
    WHERE e.account_id = target_account
    ORDER BY e.account_revision DESC
    LIMIT 1;
  IF latest_id IS NULL OR latest_decision <> 'accepted' THEN
    RETURN;
  END IF;
  INSERT INTO public.policy_acceptance_events (
    account_id, decision, origin, account_revision, prior_event_id
  ) VALUES (
    target_account, 'invalidated', 'account-state', latest_revision + 1, latest_id
  );
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION policy_access.append_account_state_invalidation(uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION policy_access.invalidate_on_account_state()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.state = 'active' AND OLD.deleted_at IS NULL
    AND (NEW.state <> 'active' OR NEW.deleted_at IS NOT NULL) THEN
    PERFORM policy_access.append_account_state_invalidation(NEW.id);
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION policy_access.invalidate_on_account_state() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER policy_account_state_invalidate
AFTER UPDATE OF state, deleted_at ON public.accounts
FOR EACH ROW EXECUTE FUNCTION policy_access.invalidate_on_account_state();
--> statement-breakpoint
CREATE FUNCTION policy_access.invalidate_on_identity_revocation()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
    PERFORM policy_access.append_account_state_invalidation(NEW.account_id);
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION policy_access.invalidate_on_identity_revocation() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER policy_identity_revocation_invalidate
AFTER UPDATE OF revoked_at ON public.auth_identities
FOR EACH ROW EXECUTE FUNCTION policy_access.invalidate_on_identity_revocation();
--> statement-breakpoint
CREATE FUNCTION policy_access.guard_legal_qualification_monotonicity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF jsonb_typeof(OLD.evidence) = 'object' AND OLD.evidence->>'kind' = 'legal-policy-acceptance' THEN
    IF jsonb_typeof(NEW.evidence) IS DISTINCT FROM 'object'
      OR NEW.evidence->>'kind' IS DISTINCT FROM 'legal-policy-acceptance'
      OR NEW.evidence->>'id' IS DISTINCT FROM OLD.evidence->>'id'
      OR NEW.evidence->>'environment' IS DISTINCT FROM OLD.evidence->>'environment'
      OR (NEW.evidence->'contractual') IS DISTINCT FROM (OLD.evidence->'contractual')
      OR (NEW.evidence->'notice') IS DISTINCT FROM (OLD.evidence->'notice')
      OR (NEW.evidence->>'source') IS DISTINCT FROM (OLD.evidence->>'source')
      OR (OLD.evidence ? 'expiresAtMs' AND (
        NOT (NEW.evidence ? 'expiresAtMs')
        OR (NEW.evidence->'expiresAtMs') IS DISTINCT FROM (OLD.evidence->'expiresAtMs')
      ))
      OR (OLD.evidence->>'status' IN ('revoked', 'superseded') AND NEW.evidence->>'status' = 'current')
      OR (OLD.evidence->>'status' NOT IN ('current', 'revoked', 'superseded'))
      OR (NEW.evidence->>'status' NOT IN ('current', 'revoked', 'superseded'))
    THEN
      RAISE EXCEPTION 'Legal qualification transitions are monotonic and immutable' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION policy_access.guard_legal_qualification_monotonicity() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER legal_qualification_monotonic
BEFORE UPDATE ON public.identity_qualifications
FOR EACH ROW EXECUTE FUNCTION policy_access.guard_legal_qualification_monotonicity();
