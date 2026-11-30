"""The Postgres connection pool, and every SQL query the service runs.

Every value goes in as a parameter (%s), never pasted into the SQL text, so
input can't become SQL. The service connects as orders_app: SELECT, INSERT and
UPDATE only (db/bootstrap/bootstrap.sql), so even a compromised service can't
DROP, DELETE or TRUNCATE anything.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

from psycopg.conninfo import make_conninfo
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

from app.config import DbConfig


def create_pool(db: DbConfig) -> AsyncConnectionPool:
    conninfo = make_conninfo(
        host=db.host,
        port=db.port,
        dbname=db.database,
        user=db.user,
        password=db.password,
        application_name="orders",  # shows up in pg_stat_activity
        connect_timeout=3,  # fail fast when the database is unreachable
        options="-c statement_timeout=5000",  # the server cancels any query running > 5 s
    )
    return AsyncConnectionPool(
        conninfo,
        min_size=1,
        max_size=10,  # per replica (RDS t4g.micro allows ~80 connections in total)
        timeout=3,  # how long a request waits for a free connection
        # Test each connection before lending it out, so a database restart
        # doesn't hand broken connections to requests.
        check=AsyncConnectionPool.check_connection,
        open=False,  # opened in the app's startup, without waiting (see api.py)
        name="orders",
    )


@dataclass(frozen=True)
class Line:
    product_id: str
    name: str
    quantity: int
    unit_price_cents: int

    @property
    def line_total_cents(self) -> int:
        return self.unit_price_cents * self.quantity


@dataclass(frozen=True)
class StoredOrder:
    id: UUID
    status: str
    total_cents: int
    currency: str
    request_hash: str
    error_code: str | None
    decline_reason: str | None
    created_at: datetime
    items: tuple[Line, ...]


_ORDER_COLUMNS = "id, status, total_cents, currency, request_hash, error_code, decline_reason, created_at"


class OrdersRepo:
    def __init__(self, pool: AsyncConnectionPool) -> None:
        self._pool = pool

    async def ping(self) -> None:
        async with self._pool.connection(timeout=1) as conn:
            await conn.execute("SELECT 1")

    async def find_by_key(self, user_sub: str, key: UUID) -> StoredOrder | None:
        """The order placed earlier with this Idempotency-Key, if any."""
        rows = await self._orders("WHERE user_sub = %s AND idempotency_key = %s", (user_sub, key))
        return rows[0] if rows else None

    async def create_pending(
        self, *, order_id: UUID, user_sub: str, key: UUID, request_hash: str, lines: list[Line], total_cents: int
    ) -> bool:
        """Saves the order as "pending", before charging. False if another request
        with the same key got there first (the UNIQUE constraint decides, so two
        simultaneous retries can't both create an order)."""
        async with self._pool.connection() as conn, conn.transaction():
            cur = await conn.execute(
                """INSERT INTO orders (id, user_sub, status, total_cents, idempotency_key, request_hash)
                   VALUES (%s, %s, 'pending', %s, %s, %s)
                   ON CONFLICT (user_sub, idempotency_key) DO NOTHING
                   RETURNING id""",
                (order_id, user_sub, total_cents, key, request_hash),
            )
            if await cur.fetchone() is None:
                return False
            async with conn.cursor() as items:
                await items.executemany(
                    """INSERT INTO order_items (order_id, line_no, product_id, name, quantity, unit_price_cents, line_total_cents)
                       VALUES (%s, %s, %s, %s, %s, %s, %s)""",
                    [
                        (order_id, n, ln.product_id, ln.name, ln.quantity, ln.unit_price_cents, ln.line_total_cents)
                        for n, ln in enumerate(lines, start=1)
                    ],
                )
            return True

    async def finish(
        self,
        order_id: UUID,
        *,
        status: str,
        error_code: str | None = None,
        decline_reason: str | None = None,
        charge_id: str | None = None,
    ) -> None:
        """Records how payment ended. Only a pending order can be finished."""
        async with self._pool.connection() as conn:
            await conn.execute(
                """UPDATE orders SET status = %s, error_code = %s, decline_reason = %s, charge_id = %s, updated_at = now()
                   WHERE id = %s AND status = 'pending'""",
                (status, error_code, decline_reason, charge_id, order_id),
            )

    async def list_for_user(self, user_sub: str, limit: int) -> list[StoredOrder]:
        """The customer's orders, newest first ("pending" ones are still being placed: not shown)."""
        return await self._orders(
            "WHERE user_sub = %s AND status <> 'pending' ORDER BY created_at DESC, id LIMIT %s", (user_sub, limit)
        )

    async def get_for_user(self, user_sub: str, order_id: UUID) -> StoredOrder | None:
        """One order, only if it belongs to this customer. Someone else's order
        looks exactly like one that doesn't exist (the API answers 404 for both)."""
        rows = await self._orders("WHERE id = %s AND user_sub = %s AND status <> 'pending'", (order_id, user_sub))
        return rows[0] if rows else None

    async def _orders(self, where: str, params: tuple[object, ...]) -> list[StoredOrder]:
        async with self._pool.connection() as conn:
            cur = conn.cursor(row_factory=dict_row)
            await cur.execute(f"SELECT {_ORDER_COLUMNS} FROM orders {where}", params)  # `where` is always a constant above
            orders = await cur.fetchall()
            if not orders:
                return []
            await cur.execute(
                """SELECT order_id, product_id, name, quantity, unit_price_cents
                   FROM order_items WHERE order_id = ANY(%s) ORDER BY order_id, line_no""",
                ([o["id"] for o in orders],),
            )
            lines: dict[UUID, list[Line]] = {}
            for r in await cur.fetchall():
                lines.setdefault(r["order_id"], []).append(
                    Line(r["product_id"], r["name"], r["quantity"], r["unit_price_cents"])
                )
        return [
            StoredOrder(
                id=o["id"],
                status=o["status"],
                total_cents=o["total_cents"],
                currency=o["currency"],
                request_hash=o["request_hash"],
                error_code=o["error_code"],
                decline_reason=o["decline_reason"],
                created_at=o["created_at"],
                items=tuple(lines.get(o["id"], [])),
            )
            for o in orders
        ]
