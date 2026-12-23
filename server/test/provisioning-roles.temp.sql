-- AI Studio P0 provisioning: roles, schema/database ownership, and ownership normalization.
--
-- Scope and order:
--   * Run as a superuser (e.g. postgres) against the target database.
--   * Fresh install: run this file BEFORE db/scripts/migrate.sh, then run migrations as
--     ai_studio_owner, load fixtures if any, then run db/provisioning/grants.sql.
--   * Existing database: run this file to normalize roles and transfer ownership of all
--     existing public tables/views/sequences/routines (including schema_migrations and
--     trigger functions) to ai_studio_owner, then run grants.sql after migrations.
--   * Idempotent: safe to rerun; existing role attributes are normalized and ownership is
--     only changed when needed.
--
-- Passwords: this file never sets or stores passwords. Deployment must set the application
-- login credential from a secret manager or runbook, for example:
--   ALTER ROLE ai_studio_app PASSWORD '<from deployment secret>';
-- Never commit real credentials to the repository.
--
-- This file creates/adjusts cluster roles only; schema objects remain owned by the migration
-- flow and are defined only in db/migrations/. Provisioning is intentionally not a migration.

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'ai_studio_owner') THEN
    CREATE ROLE ai_studio_owner NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'ai_studio_app') THEN
    CREATE ROLE ai_studio_app NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'ai_studio_approver') THEN
    CREATE ROLE ai_studio_approver NOLOGIN;
  END IF;
END
$roles$;

-- Enforce attributes even if the roles pre-existed. No password is touched here.
ALTER ROLE ai_studio_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE ai_studio_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE ai_studio_approver NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

-- Separation of duties: app is never a member of owner/approver; approver is not a member
-- of owner. Deployment grants ai_studio_approver TO specific approver login roles separately;
-- never grant ai_studio_approver TO ai_studio_app by default.
DO $separation$
DECLARE
  grp text;
  mbr text;
BEGIN
  FOR grp, mbr IN
    SELECT * FROM (VALUES
      ('ai_studio_owner', 'ai_studio_app'),
      ('ai_studio_approver', 'ai_studio_app'),
      ('ai_studio_owner', 'ai_studio_approver'),
      ('ai_studio_app', 'ai_studio_owner'),
      ('ai_studio_app', 'ai_studio_approver')
    ) AS pairs(role_name, member_name)
  LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_auth_members am
      JOIN pg_catalog.pg_roles r ON r.oid = am.roleid
      JOIN pg_catalog.pg_roles m ON m.oid = am.member
      WHERE r.rolname = grp AND m.rolname = mbr
    ) THEN
      EXECUTE format('REVOKE %I FROM %I', grp, mbr);
    END IF;
  END LOOP;
END
$separation$;

-- Schema public is owned by ai_studio_owner (the NOLOGIN migration/object owner).
-- PUBLIC loses CREATE; app/approver only get USAGE.
ALTER SCHEMA public OWNER TO ai_studio_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM ai_studio_app, ai_studio_approver;
GRANT USAGE ON SCHEMA public TO ai_studio_app, ai_studio_approver;

-- Database privileges are dynamic so this file works for any target database name.
DO $dbpriv$
DECLARE
  v_db text := current_database();
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO ai_studio_app, ai_studio_approver, ai_studio_owner', v_db);
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM ai_studio_app, ai_studio_approver', v_db);
END
$dbpriv$;

-- Transfer ownership of any existing public relations, sequences, and routines to
-- ai_studio_owner. Uses actual pg_proc identity arguments (works for trigger functions,
-- default arguments, overloads, procedures, and aggregates). On a fresh install this block
-- is a no-op; on an existing database it normalizes objects created by another owner.
DO $ownership$
DECLARE
  r record;
  fn record;
  v_owner_oid oid;
BEGIN
  SELECT oid INTO v_owner_oid
  FROM pg_catalog.pg_roles
  WHERE rolname = 'ai_studio_owner';

  FOR r IN
    SELECT c.relname, c.relkind
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
      AND c.relowner <> v_owner_oid
    ORDER BY c.relkind, c.relname
  LOOP
    CASE r.relkind
      WHEN 'S' THEN
        EXECUTE format('ALTER SEQUENCE public.%I OWNER TO ai_studio_owner', r.relname);
      WHEN 'v' THEN
        EXECUTE format('ALTER VIEW public.%I OWNER TO ai_studio_owner', r.relname);
      WHEN 'm' THEN
        EXECUTE format('ALTER MATERIALIZED VIEW public.%I OWNER TO ai_studio_owner', r.relname);
      WHEN 'f' THEN
        EXECUTE format('ALTER FOREIGN TABLE public.%I OWNER TO ai_studio_owner', r.relname);
      ELSE
        EXECUTE format('ALTER TABLE public.%I OWNER TO ai_studio_owner', r.relname);
    END CASE;
  END LOOP;

  FOR fn IN
    SELECT p.proname,
           p.prokind,
           pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proowner <> v_owner_oid
    ORDER BY p.proname, identity_args
  LOOP
    CASE fn.prokind
      WHEN 'p' THEN
        EXECUTE format('ALTER PROCEDURE public.%I(%s) OWNER TO ai_studio_owner', fn.proname, fn.identity_args);
      WHEN 'a' THEN
        EXECUTE format('ALTER AGGREGATE public.%I(%s) OWNER TO ai_studio_owner', fn.proname, fn.identity_args);
      ELSE
        EXECUTE format('ALTER FUNCTION public.%I(%s) OWNER TO ai_studio_owner', fn.proname, fn.identity_args);
    END CASE;
  END LOOP;
END
$ownership$;
