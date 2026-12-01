-- DEMO (P2.7): CREATE INDEX without CONCURRENTLY locks writes to the table while
-- the index builds (minutes on a big table = no orders). squawk must catch it.
CREATE INDEX orders_created_at_idx ON orders (created_at);
