"""Shared test tools: real JWTs, an in-memory orders repo, fake products and
payments services, and a ready-to-use test client."""

from __future__ import annotations

import io
import json
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from typing import Any

import httpx2
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient

from app.api import Deps, State, create_app
from app.auth import make_verifier
from app.clients import PaymentsClient, ProductsClient
from app.config import load_config
from app.db import Line, StoredOrder
from app.log import setup_logging
from app.metrics import create_metrics
from app.service import OrderService

ISSUER = "https://issuer.test/pool"
REQUIRED_ENV = {"DB_PASSWORD": "test-only", "JWT_ISSUER": ISSUER, "JWT_CLIENT_IDS": "frontend-client,partner-client"}


# --- tokens -------------------------------------------------------------------
class TokenKit:
    """A fresh RSA key pair; signs tokens shaped like Cognito access tokens."""

    def __init__(self) -> None:
        self.private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.public_key = self.private_key.public_key()
        self.jwk = {**json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(self.public_key)), "kid": "test-key", "alg": "RS256", "use": "sig"}

    def sign(self, key: Any = None, kid: str = "test-key", alg: str = "RS256", **claims: Any) -> str:
        now = int(time.time())
        payload = {
            "iss": ISSUER,
            "sub": "oggy-customer-sub",
            "token_use": "access",
            "client_id": "frontend-client",
            "scope": "openid email shop/orders.read shop/orders.write",
            "iat": now,
            "exp": now + 300,
            **claims,
        }
        payload = {k: v for k, v in payload.items() if v is not None}  # claim=None leaves it out
        return jwt.encode(payload, key or self.private_key, algorithm=alg, headers={"kid": kid})

    async def keys(self, token: str) -> Any:
        """A stand-in for RemoteKeys: our one public key."""
        return self.public_key


@pytest.fixture(scope="session")
def tokens() -> TokenKit:
    return TokenKit()


def bearer(token: str) -> dict[str, str]:
    return {"authorization": f"Bearer {token}"}


# --- fake repo ----------------------------------------------------------------
@dataclass
class _Row:
    order: StoredOrder
    user_sub: str
    key: uuid.UUID
    charge_id: str | None = None


@dataclass
class FakeRepo:
    """The OrdersRepo interface, in memory, with the same rules as the real
    table: unique (user_sub, key), only pending orders can be finished."""

    rows: list[_Row] = field(default_factory=list)
    down: bool = False

    async def ping(self) -> None:
        if self.down:
            raise ConnectionError("connection refused")

    async def find_by_key(self, user_sub: str, key: uuid.UUID) -> StoredOrder | None:
        return next((r.order for r in self.rows if r.user_sub == user_sub and r.key == key), None)

    async def create_pending(self, *, order_id, user_sub, key, request_hash, lines, total_cents) -> bool:
        if await self.find_by_key(user_sub, key):
            return False
        order = StoredOrder(order_id, "pending", total_cents, "USD", request_hash, None, None, datetime.now(UTC), tuple(lines))
        self.rows.append(_Row(order, user_sub, key))
        return True

    async def finish(self, order_id, *, status, error_code=None, decline_reason=None, charge_id=None) -> None:
        for row in self.rows:
            if row.order.id == order_id and row.order.status == "pending":
                row.order = replace(row.order, status=status, error_code=error_code, decline_reason=decline_reason)
                row.charge_id = charge_id

    async def list_for_user(self, user_sub: str, limit: int) -> list[StoredOrder]:
        mine = [r.order for r in self.rows if r.user_sub == user_sub and r.order.status != "pending"]
        return sorted(mine, key=lambda o: o.created_at, reverse=True)[:limit]

    async def get_for_user(self, user_sub: str, order_id: uuid.UUID) -> StoredOrder | None:
        return next((r.order for r in self.rows if r.user_sub == user_sub and r.order.id == order_id and r.order.status != "pending"), None)


# --- fake products and payments ---------------------------------------------------
CATALOG = {
    "kb-01": {"id": "kb-01", "name": "Mechanical Keyboard", "description": "", "priceCents": 8999, "currency": "USD"},
    "ms-02": {"id": "ms-02", "name": "Travel Mouse", "description": "", "priceCents": 1999, "currency": "USD"},
}


@dataclass
class FakeServices:
    """products and payments, as one httpx2 MockTransport. Change the knobs per test."""

    catalog: dict[str, dict[str, Any]] = field(default_factory=lambda: dict(CATALOG))
    products_mode: str = "ok"  # ok | timeout | error
    payments_mode: str = "approve"  # approve | decline | timeout | error
    calls: list[httpx2.Request] = field(default_factory=list)

    def handler(self, request: httpx2.Request) -> httpx2.Response:
        self.calls.append(request)
        if request.url.path.startswith("/api/products/"):
            if self.products_mode == "timeout":
                raise httpx2.ReadTimeout("timed out", request=request)
            if self.products_mode == "error":
                return httpx2.Response(500, json={"error": {"code": "INTERNAL"}})
            product = self.catalog.get(request.url.path.rsplit("/", 1)[1])
            return httpx2.Response(200, json=product) if product else httpx2.Response(404, json={"error": {"code": "NOT_FOUND"}})
        if request.url.path == "/internal/charge":
            body = json.loads(request.content)
            if self.payments_mode == "timeout":
                raise httpx2.ReadTimeout("timed out", request=request)
            if self.payments_mode == "error":
                return httpx2.Response(503, json={"error": {"code": "PAYMENT_UNAVAILABLE"}})
            result = {"chargeId": "ch_test123", "orderId": body["orderId"], "status": "approved"}
            if self.payments_mode == "decline":
                result |= {"status": "declined", "declineReason": "insufficient_funds"}
            return httpx2.Response(200, json=result)
        return httpx2.Response(404)

    def calls_to(self, path_prefix: str) -> list[httpx2.Request]:
        return [c for c in self.calls if c.url.path.startswith(path_prefix)]


# --- the app under test ---------------------------------------------------------
@dataclass
class Harness:
    client: TestClient
    repo: FakeRepo
    services: FakeServices
    state: State
    logs: io.StringIO

    def log_lines(self, msg: str | None = None) -> list[dict[str, Any]]:
        lines = [json.loads(line) for line in self.logs.getvalue().splitlines() if line.strip()]
        return [line for line in lines if msg is None or line["msg"] == msg]


@pytest.fixture
def make_app(tokens: TokenKit) -> Callable[..., Harness]:
    def build(env: dict[str, str] | None = None, *, keys: Any = None, ready: bool = True, tracer: Any = None) -> Harness:
        cfg = load_config({**REQUIRED_ENV, **(env or {})})
        logs = io.StringIO()
        log = setup_logging(cfg.log_level, stream=logs)
        services, repo, metrics = FakeServices(), FakeRepo(), create_metrics()
        http = httpx2.AsyncClient(transport=httpx2.MockTransport(services.handler))
        service = OrderService(
            repo,  # type: ignore[arg-type]
            ProductsClient(http, "http://products:8080", cfg.products_timeout_ms, tracer),
            PaymentsClient(http, "http://payments:8080", cfg.payments_timeout_ms, tracer),
            metrics,
            log,
        )
        state = State(ready=ready)
        deps = Deps(repo=repo, service=service, verify=make_verifier(cfg.auth, keys or tokens.keys))  # type: ignore[arg-type]
        app = create_app(log, deps, metrics, state=state, tracer=tracer)
        return Harness(TestClient(app, raise_server_exceptions=False), repo, services, state, logs)

    return build


ORDER_HEADERS_CT = {"content-type": "application/json", "idempotency-key": "11111111-1111-4111-8111-111111111111"}


def order_headers(token: str, key: str | None = None) -> dict[str, str]:
    return {**bearer(token), "idempotency-key": key or str(uuid.uuid4()), "content-type": "application/json"}


def stored(order_id: uuid.UUID, *, status: str = "paid", minutes_ago: int = 0) -> StoredOrder:
    """A finished order for seeding the fake repo."""
    created = datetime.fromtimestamp(time.time() - minutes_ago * 60, UTC)
    return StoredOrder(order_id, status, 8999, "USD", "0" * 64, None, None, created, (Line("kb-01", "Mechanical Keyboard", 1, 8999),))
