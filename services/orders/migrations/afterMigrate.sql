-- Flyway callback: runs after every `flyway migrate`, so it must be idempotent.
--
-- bootstrap.sql's default privileges give orders_app SELECT/INSERT/UPDATE on
-- every table orders_owner creates, including Flyway's own history table.
-- Take that back: the running app must never read or rewrite which
-- migrations ran.
REVOKE ALL ON TABLE flyway_schema_history FROM orders_app;
