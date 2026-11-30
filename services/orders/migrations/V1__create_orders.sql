-- V1: orders and their lines.
--
-- Run by Flyway as orders_owner. Never edit a migration that has run; add a
-- new V<n>__*.sql (forward-only). The CHECK constraints repeat the API
-- contract's rules (api/openapi.yaml, Order) as the last line of defence.
-- Integers are bigint throughout (money in cents can get large; Squawk, the
-- migration linter in CI, also flags plain int).

CREATE TABLE orders (
    id              uuid        PRIMARY KEY,
    -- The customer: the JWT "sub". Orders are only ever read by their owner.
    user_sub        text        NOT NULL CHECK (length(user_sub) BETWEEN 1 AND 128),
    -- "pending" exists only while the order is being placed (the API never shows it).
    status          text        NOT NULL CHECK (status IN ('pending', 'paid', 'payment_declined', 'payment_error')),
    total_cents     bigint      NOT NULL CHECK (total_cents > 0),
    currency        text        NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
    -- Idempotency: the client's key for this order, and a hash of the request
    -- body, so a retry with the same key but a different body can be refused.
    idempotency_key uuid        NOT NULL,
    request_hash    text        NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    -- How payment ended: PAYMENT_DECLINED / PAYMENT_ERROR / PAYMENT_TIMEOUT.
    error_code      text,
    decline_reason  text,
    charge_id       text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    -- Keys are unique per customer: one customer can't collide with, or
    -- replay, another customer's order by guessing their key.
    CONSTRAINT orders_user_idempotency_key UNIQUE (user_sub, idempotency_key),
    CONSTRAINT orders_paid_has_charge CHECK (status <> 'paid' OR charge_id IS NOT NULL)
);

-- "My orders, newest first" is the main query.
CREATE INDEX orders_user_created_idx ON orders (user_sub, created_at DESC);

CREATE TABLE order_items (
    order_id         uuid   NOT NULL REFERENCES orders (id),
    line_no          bigint NOT NULL CHECK (line_no BETWEEN 1 AND 20),
    product_id       text   NOT NULL CHECK (product_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    -- Name and price are copied at order time: if the catalog changes later,
    -- the order still shows what was actually bought, at the price paid.
    name             text   NOT NULL,
    quantity         bigint NOT NULL CHECK (quantity BETWEEN 1 AND 99),
    unit_price_cents bigint NOT NULL CHECK (unit_price_cents > 0),
    line_total_cents bigint NOT NULL CHECK (line_total_cents = unit_price_cents * quantity),
    PRIMARY KEY (order_id, line_no)
);
