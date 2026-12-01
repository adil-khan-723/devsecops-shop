"""The Postgres connection pool, and every SQL query the service runs.

Every value goes in as a parameter (%s), never pasted into the SQL text, so
input can't become SQL. The service connects as orders_app: SELECT, INSERT and
UPDATE only (db/bootstrap/bootstrap.sql), so even a compromised service can't
DROP, DELETE or TRUNCATE anything.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

from psycopg.conninfo import make_conninfo
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

from opentelemetry.trace import Tracer

from app.config import DbConfig
from app.tracing import child_span, local_tracer


def create_pool(db: DbConfig, iam_token: Callable[[], Awaitable[str]] | None = None) -> AsyncConnectionPool:
    """iam_token (DB_AUTH_MODE=iam): makes a fresh token, see iam.py."""
    if db.auth_mode == "iam" and iam_token is None:
        raise ValueError("DB_AUTH_MODE=iam needs an IAM token source")
    tls = {"sslmode": "verify-full", "sslrootcert": db.ssl_root_cert} if db.ssl_mode == "verify-full" else {"sslmode": "disable"}
    conninfo = make_conninfo(
        host=db.host,
        port=db.port,
        dbname=db.database,
        user=db.user,
        application_name="orders",  # shows up in pg_stat_activity
        connect_timeout=3,  # fail fast when the database is unreachable
        options="-c statement_timeout=5000",  # the server cancels any query running > 5 s
        **tls,  # verify-full: signed by our CA AND for db.host, so nobody in between can catch a token
        **({"password": db.password} if db.auth_mode == "password" else {}),
    )

    async def fresh_token() -> dict[str, str]:
        # Called for EVERY new connection: a token lives 15 minutes, pooled
        # connections longer, so each connection gets its own. (Open ones stay valid.)
        assert iam_token is not None
        return {"password": await iam_token()}

    return AsyncConnectionPool(
        conninfo,
        kwargs=fresh_token if db.auth_mode == "iam" else None,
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


# Every SELECT on orders, written out in full: the SQL text is always one of
# these constants, and only the values (%s) come from the request.
_SELECT_ORDERS = (
    "SELECT id, status, total_cents, currency, request_hash, error_code, decline_reason, created_at FROM orders "
)
_BY_KEY = _SELECT_ORDERS + "WHERE user_sub = %s AND idempotency_key = %s"
_MINE = _SELECT_ORDERS + "WHERE user_sub = %s AND status <> 'pending' ORDER BY created_at DESC, id LIMIT %s"
_ONE_OF_MINE = _SELECT_ORDERS + "WHERE id = %s AND user_sub = %s AND status <> 'pending'"


class OrdersRepo:
    def __init__(self, pool: AsyncConnectionPool, tracer: Tracer | None = None) -> None:
        self._pool = pool
        self._tracer = tracer or local_tracer()

    def _span(self, name: str, sql: str):  # type: ignore[no-untyped-def]
        # Only the SQL text (with %s placeholders) is recorded, never the values.
        return child_span(self._tracer, f"pg {name}", {"db.system.name": "postgresql", "db.query.text": " ".join(sql.split())})

    async def ping(self) -> None:
        async with self._pool.connection(timeout=1) as conn:
            await conn.execute("SELECT 1")

    async def find_by_key(self, user_sub: str, key: UUID) -> StoredOrder | None:
        """The order placed earlier with this Idempotency-Key, if any."""
        rows = await self._orders(_BY_KEY, (user_sub, key))
        return rows[0] if rows else None

    async def create_pending(
        self, *, order_id: UUID, user_sub: str, key: UUID, request_hash: str, lines: list[Line], total_cents: int
    ) -> bool:
        """Saves the order as "pending", before charging. False if another request
        with the same key got there first (the UNIQUE constraint decides, so two
        simultaneous retries can't both create an order)."""
        sql = """INSERT INTO orders (id, user_sub, status, total_cents, idempotency_key, request_hash)
                 VALUES (%s, %s, 'pending', %s, %s, %s)
                 ON CONFLICT (user_sub, idempotency_key) DO NOTHING
                 RETURNING id"""
        with self._span("INSERT orders", sql):
            return await self._create_pending(sql, order_id, user_sub, key, request_hash, lines, total_cents)

    async def _create_pending(
        self, sql: str, order_id: UUID, user_sub: str, key: UUID, request_hash: str, lines: list[Line], total_cents: int
    ) -> bool:
        async with self._pool.connection() as conn, conn.transaction():
            cur = await conn.execute(sql, (order_id, user_sub, total_cents, key, request_hash))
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
        sql = """UPDATE orders SET status = %s, error_code = %s, decline_reason = %s, charge_id = %s, updated_at = now()
                 WHERE id = %s AND status = 'pending'"""
        with self._span("UPDATE orders", sql):
            async with self._pool.connection() as conn:
                await conn.execute(sql, (status, error_code, decline_reason, charge_id, order_id))

    async def list_for_user(self, user_sub: str, limit: int) -> list[StoredOrder]:
        """The customer's orders, newest first ("pending" ones are still being placed: not shown)."""
        return await self._orders(_MINE, (user_sub, limit))

    async def get_for_user(self, user_sub: str, order_id: UUID) -> StoredOrder | None:
        """One order, only if it belongs to this customer. Someone else's order
        looks exactly like one that doesn't exist (the API answers 404 for both)."""
        rows = await self._orders(_ONE_OF_MINE, (order_id, user_sub))
        return rows[0] if rows else None

    async def _orders(self, query: str, params: tuple[object, ...]) -> list[StoredOrder]:
        """query: one of the _SELECT_ORDERS constants above, never built from input."""
        with self._span("SELECT orders", query):
            return await self._select_orders(query, params)

    async def _select_orders(self, query: str, params: tuple[object, ...]) -> list[StoredOrder]:
        async with self._pool.connection() as conn:
            cur = conn.cursor(row_factory=dict_row)
            await cur.execute(query, params)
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
