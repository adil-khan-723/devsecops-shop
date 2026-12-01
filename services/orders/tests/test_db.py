"""Against a real Postgres set up like the real one (bootstrap.sql roles +
Flyway migrations). Run with:  scripts/with-test-deps.sh orders uv run pytest
(see README). Plain `uv run pytest` skips this file."""

from __future__ import annotations

import asyncio
import json
import os
import uuid

import psycopg
import pytest
from psycopg.conninfo import make_conninfo

from app.config import DbConfig
from app.db import Line, OrdersRepo, create_pool
from conftest import bearer, order_headers

pytestmark = pytest.mark.skipif(not os.environ.get("TEST_DB_HOST"), reason="needs Postgres: run with scripts/with-test-deps.sh")

DENIED = "42501"  # insufficient_privilege


def db(user: str, password_var: str, database: str = "orders") -> DbConfig:
    return DbConfig(os.environ["TEST_DB_HOST"], int(os.environ["TEST_DB_PORT"]), database, user, os.environ[password_var])


def connect(cfg: DbConfig) -> psycopg.Connection:
    return psycopg.connect(make_conninfo(host=cfg.host, port=cfg.port, dbname=cfg.database, user=cfg.user, password=cfg.password), autocommit=True)


async def with_repo(fn):
    pool = create_pool(db("orders_app", "ORDERS_APP_PASSWORD"))
    await pool.open(wait=True)
    try:
        return await fn(OrdersRepo(pool))
    finally:
        await pool.close()


LINES = [Line("kb-01", "Mechanical Keyboard", 1, 8999), Line("ms-02", "Travel Mouse", 2, 1999)]


def new_order(repo: OrdersRepo, user: str = "oggy-db-test", key: uuid.UUID | None = None):
    return repo.create_pending(order_id=uuid.uuid4(), user_sub=user, key=key or uuid.uuid4(), request_hash="a" * 64,
                               lines=LINES, total_cents=12997)


class TestMigrations:
    def test_migrations_ran(self):
        """V1 ran first, and every migration so far succeeded (later ones may be added)."""
        with connect(db("orders_owner", "ORDERS_OWNER_PASSWORD")) as conn:
            rows = conn.execute(
                "SELECT version, success FROM flyway_schema_history WHERE version IS NOT NULL ORDER BY installed_rank"
            ).fetchall()
        assert rows[0] == ("1", True)
        assert all(success for _, success in rows), rows


class TestRepo:
    def test_create_finish_and_read_back(self):
        async def go(repo: OrdersRepo):
            key = uuid.uuid4()
            assert await new_order(repo, key=key) is True
            pending = await repo.find_by_key("oggy-db-test", key)
            assert pending.status == "pending"
            assert await repo.get_for_user("oggy-db-test", pending.id) is None, "pending orders aren't shown"
            await repo.finish(pending.id, status="paid", charge_id="ch_1")
            done = await repo.get_for_user("oggy-db-test", pending.id)
            assert done.status == "paid"
            assert [(ln.product_id, ln.quantity, ln.line_total_cents) for ln in done.items] == [("kb-01", 1, 8999), ("ms-02", 2, 3998)]
            assert done.total_cents == 12997
            assert await repo.get_for_user("someone-else", pending.id) is None, "not yours = not found"

        asyncio.run(with_repo(go))

    def test_finish_only_changes_pending_orders(self):
        async def go(repo: OrdersRepo):
            key = uuid.uuid4()
            await new_order(repo, key=key)
            order = await repo.find_by_key("oggy-db-test", key)
            await repo.finish(order.id, status="paid", charge_id="ch_1")
            await repo.finish(order.id, status="payment_error", error_code="PAYMENT_ERROR")  # too late: ignored
            assert (await repo.find_by_key("oggy-db-test", key)).status == "paid"

        asyncio.run(with_repo(go))

    def test_list_newest_first_with_limit(self):
        user = f"lister-{uuid.uuid4()}"

        async def go(repo: OrdersRepo):
            ids = []
            for _ in range(3):
                key = uuid.uuid4()
                await new_order(repo, user=user, key=key)
                o = await repo.find_by_key(user, key)
                await repo.finish(o.id, status="paid", charge_id="ch")
                ids.append(o.id)
            listed = await repo.list_for_user(user, 2)
            assert [o.id for o in listed] == [ids[2], ids[1]]

        asyncio.run(with_repo(go))

    def test_two_simultaneous_requests_with_the_same_key_exactly_one_wins(self):
        async def go(repo: OrdersRepo):
            key = uuid.uuid4()
            results = await asyncio.gather(*(new_order(repo, key=key) for _ in range(8)))
            assert sorted(results) == [False] * 7 + [True]

        asyncio.run(with_repo(go))


class TestConstraints:
    @pytest.mark.parametrize(
        ("sql", "constraint"),
        [
            ("INSERT INTO orders (id, user_sub, status, total_cents, idempotency_key, request_hash) VALUES (gen_random_uuid(), 'u', 'shipped', 1, gen_random_uuid(), repeat('a', 64))", "orders_status_check"),
            ("INSERT INTO orders (id, user_sub, status, total_cents, idempotency_key, request_hash) VALUES (gen_random_uuid(), 'u', 'paid', 1, gen_random_uuid(), repeat('a', 64))", "orders_paid_has_charge"),
            ("INSERT INTO orders (id, user_sub, status, total_cents, idempotency_key, request_hash) VALUES (gen_random_uuid(), 'u', 'pending', 0, gen_random_uuid(), repeat('a', 64))", "orders_total_cents_check"),
        ],
    )
    def test_the_database_refuses_impossible_orders(self, sql, constraint):
        with connect(db("orders_app", "ORDERS_APP_PASSWORD")) as conn, pytest.raises(psycopg.errors.CheckViolation, match=constraint):
            conn.execute(sql)

    def test_line_total_must_add_up(self):
        with connect(db("orders_app", "ORDERS_APP_PASSWORD")) as conn:
            oid = uuid.uuid4()
            conn.execute("INSERT INTO orders (id, user_sub, status, total_cents, idempotency_key, request_hash) VALUES (%s, 'u', 'pending', 10, gen_random_uuid(), repeat('a', 64))", (oid,))
            with pytest.raises(psycopg.errors.CheckViolation, match="order_items_check"):
                conn.execute("INSERT INTO order_items VALUES (%s, 1, 'kb-01', 'Keyboard', 2, 5, 9)", (oid,))  # 2 x 5 is not 9


class TestLeastPrivilege:
    """orders_app can do what the service needs, and nothing else."""

    @pytest.mark.parametrize(
        "sql",
        ["DROP TABLE orders", "DELETE FROM orders", "TRUNCATE order_items", "CREATE TABLE evil (x int)",
         "ALTER TABLE orders ADD COLUMN x int", "SELECT * FROM flyway_schema_history"],
    )
    def test_denied(self, sql):
        with connect(db("orders_app", "ORDERS_APP_PASSWORD")) as conn, pytest.raises(psycopg.Error) as err:
            conn.execute(sql)
        assert err.value.sqlstate == DENIED

    def test_products_app_cannot_connect_to_the_orders_database(self):
        with pytest.raises(psycopg.OperationalError, match="permission denied for database"):
            connect(db("products_app", "PRODUCTS_APP_PASSWORD"))


class TestThroughHttp:
    """The real app on the real database (products and payments still faked)."""

    def test_place_replay_list_get(self, tokens):
        import io

        import httpx2
        from fastapi.testclient import TestClient

        from app.api import Deps, State, create_app
        from app.auth import make_verifier
        from app.clients import PaymentsClient, ProductsClient
        from app.config import load_config
        from app.log import setup_logging
        from app.metrics import create_metrics
        from app.service import OrderService
        from conftest import REQUIRED_ENV, FakeServices

        from opentelemetry.sdk.trace.export import SimpleSpanProcessor
        from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

        from app.tracing import create_tracer_provider

        exporter = InMemorySpanExporter()
        tracer = create_tracer_provider({}, [SimpleSpanProcessor(exporter)]).get_tracer("orders")
        cfg, metrics = load_config(REQUIRED_ENV), create_metrics()
        log = setup_logging("info", stream=io.StringIO())
        http = httpx2.AsyncClient(transport=httpx2.MockTransport(FakeServices().handler))
        pool = create_pool(db("orders_app", "ORDERS_APP_PASSWORD"))
        repo = OrdersRepo(pool, tracer)
        service = OrderService(repo, ProductsClient(http, "http://products:8080", 2000),
                               PaymentsClient(http, "http://payments:8080", 3000), metrics, log)
        deps = Deps(repo=repo, service=service, verify=make_verifier(cfg.auth, tokens.keys),
                    startup=lambda: pool.open(wait=True), shutdown=pool.close)
        app = create_app(log, deps, metrics, state=State(ready=True), tracer=tracer)

        user = f"http-{uuid.uuid4()}"
        token, key = tokens.sign(sub=user), str(uuid.uuid4())
        body = json.dumps({"items": [{"productId": "kb-01", "quantity": 2}]})
        with TestClient(app) as client:
            assert client.get("/readyz").status_code == 200
            first = client.post("/api/orders", content=body, headers=order_headers(token, key))
            assert first.status_code == 201, first.text
            assert first.json()["totalCents"] == 2 * 8999
            again = client.post("/api/orders", content=body, headers=order_headers(token, key))
            assert again.headers["idempotent-replayed"] == "true"
            assert again.json() == first.json()
            listed = client.get("/api/orders", headers=bearer(token)).json()["items"]
            assert [o["id"] for o in listed] == [first.json()["id"]]
            assert client.get(f"/api/orders/{first.json()['id']}", headers=bearer(token)).json() == first.json()

        # Each query is a span under the request; the SQL text is recorded, never the values.
        db_spans = [s for s in exporter.get_finished_spans() if s.name.startswith("pg ")]
        assert {s.name for s in db_spans} == {"pg SELECT orders", "pg INSERT orders", "pg UPDATE orders"}
        for span in db_spans:
            assert span.parent is not None, f"{span.name} is a child of its request"
            assert "%s" in span.attributes["db.query.text"]
            assert user not in json.dumps(dict(span.attributes)), "no values (like the customer ID) in spans"
