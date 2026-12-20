DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'resume_identity_runtime') THEN
    CREATE ROLE resume_identity_runtime NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint
CREATE SCHEMA identity_access;
--> statement-breakpoint
REVOKE ALL ON SCHEMA identity_access FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA identity_access TO resume_identity_runtime;
--> statement-breakpoint
CREATE FUNCTION identity_access.current_account_id()
RETURNS uuid
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT nullif(current_setting('resume_studio.account_id', true), '')::uuid
$$;
--> statement-breakpoint
CREATE FUNCTION identity_access.resolve_clerk_identity(
  verified_issuer text, verified_subject text, lock_for_write boolean DEFAULT false
)
RETURNS TABLE(outcome text, account_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF lock_for_write THEN
    PERFORM 1 FROM public.auth_identities i
      JOIN public.accounts a ON a.id = i.account_id
      WHERE i.provider = 'clerk' AND i.issuer = verified_issuer AND i.subject = verified_subject
      FOR SHARE OF i, a;
  END IF;
  RETURN QUERY SELECT
    CASE WHEN i.revoked_at IS NULL AND a.state = 'active' AND a.deleted_at IS NULL
      THEN 'verified' ELSE 'access_denied' END,
    CASE WHEN i.revoked_at IS NULL AND a.state = 'active' AND a.deleted_at IS NULL
      THEN a.id ELSE NULL END
  FROM public.auth_identities i
  JOIN public.accounts a ON a.id = i.account_id
  WHERE i.provider = 'clerk' AND i.issuer = verified_issuer AND i.subject = verified_subject;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'setup_required'::text, NULL::uuid;
  END IF;
END
$$;
--> statement-breakpoint
CREATE FUNCTION identity_access.provision_clerk_identity(verified_issuer text, verified_subject text)
RETURNS TABLE(outcome text, account_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  new_account_id uuid;
  violated_constraint text;
BEGIN
  IF NOT EXISTS (
    SELECT FROM public.auth_identities i
      WHERE i.provider = 'clerk' AND i.issuer = verified_issuer AND i.subject = verified_subject
  ) THEN
    BEGIN
      INSERT INTO public.accounts DEFAULT VALUES RETURNING id INTO new_account_id;
      INSERT INTO public.auth_identities (account_id, provider, issuer, subject)
        VALUES (new_account_id, 'clerk', verified_issuer, verified_subject);
    EXCEPTION WHEN unique_violation THEN
      -- The subtransaction removes the losing account as well as its attempted link.
      GET STACKED DIAGNOSTICS violated_constraint = CONSTRAINT_NAME;
      IF violated_constraint <> 'auth_identities_provider_issuer_subject_key' THEN RAISE; END IF;
    END;
  END IF;
  RETURN QUERY SELECT * FROM identity_access.resolve_clerk_identity(verified_issuer, verified_subject, true);
END
$$;
--> statement-breakpoint
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA identity_access FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA identity_access TO resume_identity_runtime;
--> statement-breakpoint
ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.auth_identities ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY account_self ON public.accounts FOR SELECT TO resume_identity_runtime
  USING (id = identity_access.current_account_id() AND state = 'active' AND deleted_at IS NULL);
--> statement-breakpoint
GRANT SELECT (id, state) ON public.accounts TO resume_identity_runtime;
