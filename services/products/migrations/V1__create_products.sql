-- V1: the product catalog.
--
-- Run by Flyway as products_owner. Never edit a migration that has run:
-- Flyway stores each file's checksum and refuses to continue if one changes.
-- Changes go in a new V<n>__*.sql (forward-only).
--
-- The CHECK constraints repeat the API contract's rules (api/openapi.yaml,
-- Product). The service validates first; the database is the last line of
-- defence if a bug or a manual INSERT gets past it.

CREATE TABLE products (
    id          text        PRIMARY KEY
                            CHECK (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(id) BETWEEN 2 AND 32),
    name        text        NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
    description text        NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
    -- Money as integer cents, never floating point (0.1 + 0.2 != 0.3).
    price_cents bigint      NOT NULL CHECK (price_cents BETWEEN 1 AND 100000000),
    currency    text        NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
