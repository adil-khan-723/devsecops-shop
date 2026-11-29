-- bootstrap.sql: creates the databases and roles for every service (P1.7).
--
-- What it sets up (PROJECT_GOAL §5.8, "database per service"):
--   databases  products, orders
--   roles      <svc>_owner  owns the database and its schema. Used ONLY by that
--                           service's Flyway migrations (CREATE/ALTER happen here).
--              <svc>_app    SELECT, INSERT, UPDATE on the tables, nothing else.
--                           Used by the running service. It can't DROP, DELETE,
--                           TRUNCATE or CREATE, and it can't connect to the
--                           other service's database.
--
-- Idempotent: safe to run again; anything that exists is left alone. (In
-- password mode the passwords are set again, which is how a changed local
-- password gets applied.)
--
-- Run as the master user, with psql (\gexec, \if and \connect are psql
-- features, not SQL):
--
--   psql -v ON_ERROR_STOP=1 -v auth_mode=password -d postgres -f bootstrap.sql
--
--   auth_mode=password  local. Passwords are read from the environment
--                       variables PRODUCTS_OWNER_PASSWORD, PRODUCTS_APP_PASSWORD,
--                       ORDERS_OWNER_PASSWORD, ORDERS_APP_PASSWORD (environment,
--                       not -v arguments, so they never show up in `ps`).
--   auth_mode=iam       AWS RDS. No passwords at all: the roles get rds_iam and
--                       log in with 15-minute IAM tokens.

\set ON_ERROR_STOP on

\if :{?auth_mode}
\else
  \set auth_mode password
\endif

-- Fail fast on a typo like "IAM" or "passwd". (psql variables can't be used
-- inside a DO block, so the value is passed in through a session setting.)
SELECT set_config('bootstrap.auth_mode', :'auth_mode', false) AS auth_mode_setting \gset
DO $$
BEGIN
  IF current_setting('bootstrap.auth_mode') NOT IN ('password', 'iam') THEN
    RAISE EXCEPTION 'auth_mode must be "password" or "iam", got "%"', current_setting('bootstrap.auth_mode');
  END IF;
END
$$;
SELECT :'auth_mode' = 'iam' AS iam_mode \gset

-- ---------------------------------------------------------------------------
-- 1. Roles (created only if missing)
-- ---------------------------------------------------------------------------
SELECT format('CREATE ROLE %I LOGIN', role)
FROM unnest(ARRAY['products_owner', 'products_app', 'orders_owner', 'orders_app']) AS role
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = role)
\gexec

\if :iam_mode
  -- rds_iam (an RDS built-in role) lets these roles log in with an IAM token.
  GRANT rds_iam TO products_owner, products_app, orders_owner, orders_app;
  -- And no password at all, so there is nothing to steal or leak.
  ALTER ROLE products_owner PASSWORD NULL;
  ALTER ROLE products_app   PASSWORD NULL;
  ALTER ROLE orders_owner   PASSWORD NULL;
  ALTER ROLE orders_app     PASSWORD NULL;
\else
  -- An unset variable becomes "" here, so a missing one is caught below
  -- instead of silently becoming part of a password.
  \set products_owner_password `printf '%s' "$PRODUCTS_OWNER_PASSWORD"`
  \set products_app_password   `printf '%s' "$PRODUCTS_APP_PASSWORD"`
  \set orders_owner_password   `printf '%s' "$ORDERS_OWNER_PASSWORD"`
  \set orders_app_password     `printf '%s' "$ORDERS_APP_PASSWORD"`
  SELECT set_config('bootstrap.have_passwords',
           (length(:'products_owner_password') > 0 AND length(:'products_app_password') > 0
            AND length(:'orders_owner_password') > 0 AND length(:'orders_app_password') > 0)::text,
           false) AS have_passwords_setting \gset
  DO $$
  BEGIN
    IF NOT current_setting('bootstrap.have_passwords')::boolean THEN
      RAISE EXCEPTION 'auth_mode=password needs PRODUCTS_OWNER_PASSWORD, PRODUCTS_APP_PASSWORD, ORDERS_OWNER_PASSWORD and ORDERS_APP_PASSWORD set (non-empty) in the environment';
    END IF;
  END
  $$;
  -- The server stores only a SCRAM-SHA-256 hash. (These statements carry the
  -- plain password, so never turn on log_statement=ddl while running this.)
  ALTER ROLE products_owner PASSWORD :'products_owner_password';
  ALTER ROLE products_app   PASSWORD :'products_app_password';
  ALTER ROLE orders_owner   PASSWORD :'orders_owner_password';
  ALTER ROLE orders_app     PASSWORD :'orders_app_password';
\endif

-- ---------------------------------------------------------------------------
-- 2. Databases, each owned by its service's _owner role
-- ---------------------------------------------------------------------------
-- To hand a database to a role, the master must be a member of that role. On
-- RDS the master is not a true superuser, so this is needed there. (A local
-- superuser already counts as a member of every role, so it's skipped.)
SELECT format('GRANT %I TO CURRENT_USER', role)
FROM unnest(ARRAY['products_owner', 'orders_owner']) AS role
WHERE NOT pg_has_role(current_user, role, 'MEMBER')
\gexec

SELECT format('CREATE DATABASE %I OWNER %I', db, db || '_owner')
FROM unnest(ARRAY['products', 'orders']) AS db
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = db)
\gexec

-- By default every role may connect to every database. Only a service's own
-- roles may connect to its database (the owner can, as owner).
REVOKE ALL ON DATABASE products FROM PUBLIC;
GRANT CONNECT ON DATABASE products TO products_app;
REVOKE ALL ON DATABASE orders FROM PUBLIC;
GRANT CONNECT ON DATABASE orders TO orders_app;

-- ---------------------------------------------------------------------------
-- 3. Inside each database: schema access and default privileges
-- ---------------------------------------------------------------------------
-- Schema "public" belongs to the database owner (PostgreSQL 15+), so only
-- <svc>_owner can create tables in it. "Default privileges" mean: every table
-- the owner creates later (in a migration) is automatically readable and
-- writable by the app role, with no GRANT needed in each migration.

\connect products
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO products_app;
ALTER DEFAULT PRIVILEGES FOR ROLE products_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE ON TABLES TO products_app;
ALTER DEFAULT PRIVILEGES FOR ROLE products_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO products_app;

\connect orders
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO orders_app;
ALTER DEFAULT PRIVILEGES FOR ROLE orders_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE ON TABLES TO orders_app;
ALTER DEFAULT PRIVILEGES FOR ROLE orders_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO orders_app;

\echo 'bootstrap: done (auth_mode=':auth_mode')'
