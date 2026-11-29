-- Flyway callback: runs after every `flyway migrate`, so it must be idempotent.
--
-- bootstrap.sql's default privileges give products_app SELECT/INSERT/UPDATE on
-- every table products_owner creates. That includes Flyway's own history table,
-- so take it back: the running app must never be able to read or rewrite the
-- record of which migrations ran.
REVOKE ALL ON TABLE flyway_schema_history FROM products_app;
