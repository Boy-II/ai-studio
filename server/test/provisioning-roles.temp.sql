-- TEMPORARY B-side equivalent provisioning for G blocker 5 verification.
-- A (p0-data) is delivering the authoritative db/provisioning/roles.sql; until
-- that file lands in the pinned 14cacc0 baseline, this B-only fallback creates
-- the same two roles (ai_studio_owner migration owner, ai_studio_app app login)
-- on the disposable test cluster. Do not modify p0-data from B.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_studio_owner') THEN
    CREATE ROLE ai_studio_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_studio_app') THEN
    CREATE ROLE ai_studio_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;
