"""The HTTP app: the shared behaviour every request gets (request ID, access log,
metrics, body limit, one error format) plus the routes.

  POST /api/orders          place an order        scope shop/orders.write, Idempotency-Key
  GET  /api/orders          my orders, newest     scope shop/orders.read
  GET  /api/orders/{id}     one of my orders      scope shop/orders.read
  GET  /healthz /readyz /metrics                  platform (not under /api: never exposed)
"""

from __future__ import annotations

import asyncio
import json
import re
import time
import uuid
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager, nullcontext
from dataclasses import dataclass
from typing import Any

from fastapi import Depends, FastAPI, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from prometheus_client import CONTENT_TYPE_LATEST, generate_latest
from pydantic import ValidationError
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.auth import User, authenticate
from app.db import OrdersRepo
from app.errors import ApiError, error_response
from app.log import Log, request_id_var, user_id_var
from app.metrics import Metrics
from app.service import OrderCreate, OrderService, to_api
from app.tracing import extract, local_tracer, mark_error
from opentelemetry.trace import SpanKind, Tracer

# A caller-supplied request ID is only trusted if it looks like an ID.
VALID_REQUEST_ID = re.compile(r"[A-Za-z0-9._-]{1,128}")
# Probes run every few seconds: logged at debug and not traced, so they don't bury real traffic.
QUIET_ROUTES = {"GET /healthz", "GET /readyz", "GET /metrics"}
UNTRACED_PATHS = {"/healthz", "/readyz", "/metrics"}
MAX_BODY_BYTES = 64 * 1024  # an order is < 2 KB; refuse huge bodies early
UUID_TEXT = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")


@dataclass
class State:
    ready: bool = False  # False while starting and while shutting down


@dataclass(frozen=True)
class Deps:
    """Everything the app talks to. Real ones in main; fakes in unit tests."""

    repo: OrdersRepo
    service: OrderService
    verify: Callable[[str], Awaitable[User]]
    startup: Callable[[], Awaitable[None]] | None = None
    shutdown: Callable[[], Awaitable[None]] | None = None


class BodyTooLarge(ApiError):
    def __init__(self) -> None:
        super().__init__(413, "PAYLOAD_TOO_LARGE", "request body too large")


def create_app(
    log: Log, deps: Deps, metrics: Metrics, *, state: State, readiness_timeout: float = 1.0, tracer: Tracer | None = None
) -> FastAPI:
    @asynccontextmanager
    async def lifespan(_: FastAPI):
        if deps.startup:
            await deps.startup()
        yield
        if deps.shutdown:
            await deps.shutdown()

    # No /docs, /redoc or /openapi.json: the contract lives in api/, and public
    # auto-generated docs on a production service are just extra attack surface.
    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.log = log
    app.state.verify = deps.verify
    app.add_middleware(RequestContext, log=log, metrics=metrics, tracer=tracer or local_tracer())

    # --- errors: always the contract's Error shape --------------------------
    @app.exception_handler(ApiError)
    async def on_api_error(_: Request, err: ApiError) -> JSONResponse:
        return error_response(err.status, err.code, err.message, err.headers)

    @app.exception_handler(RequestValidationError)
    async def on_validation_error(_: Request, err: RequestValidationError) -> JSONResponse:
        # FastAPI's default is 422 with its own format; the contract says 400 + Error.
        return error_response(400, "VALIDATION_FAILED", _first_error(err.errors()))

    @app.exception_handler(StarletteHTTPException)
    async def on_http_error(_: Request, err: StarletteHTTPException) -> JSONResponse:
        code, message = {404: ("NOT_FOUND", "no such route"), 405: ("METHOD_NOT_ALLOWED", "method not allowed")}.get(
            err.status_code, ("BAD_REQUEST", "bad request")
        )
        return error_response(err.status_code, code, message)

    # --- platform routes --------------------------------------------------
    @app.get("/healthz")
    async def healthz() -> dict[str, str]:
        # Liveness never checks dependencies (a DB outage must not restart every pod).
        return {"status": "ok"}

    @app.get("/readyz")
    async def readyz() -> JSONResponse:
        if state.ready:
            try:
                await asyncio.wait_for(deps.repo.ping(), timeout=readiness_timeout)
                return JSONResponse({"status": "ok"})
            except Exception as err:  # noqa: BLE001: any failure means "not ready"
                message = str(err) or f"no database connection within {readiness_timeout:g} s"
                log.warn("not ready: database check failed", err={"type": type(err).__name__, "message": message})
        return JSONResponse({"status": "not_ready"}, status_code=503)

    @app.get("/metrics")
    async def metrics_route() -> Response:
        return Response(generate_latest(metrics.registry), media_type=CONTENT_TYPE_LATEST)

    # --- orders -----------------------------------------------------------
    def scope_required(scope: str) -> Callable[[Request], Awaitable[User]]:
        # A dependency runs BEFORE FastAPI validates query parameters, so callers
        # without a valid token never see validation details.
        async def dependency(request: Request) -> User:
            return await authenticate(request, scope)

        return dependency

    @app.post("/api/orders")
    async def create_order(request: Request, user: User = Depends(scope_required("shop/orders.write"))) -> JSONResponse:
        key = _idempotency_key(request.headers.get("idempotency-key"))
        # The body is read by hand, AFTER the token check (FastAPI would read it first).
        if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
            raise ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "unsupported content type")
        try:
            order = OrderCreate.model_validate_json(await request.body())
        except ValidationError as err:
            raise ApiError(400, "VALIDATION_FAILED", _first_error(err.errors())) from None

        outcome = await deps.service.place(user, key, order)
        headers = {"idempotent-replayed": "true" if outcome.replayed else "false"}
        if outcome.order is not None:
            headers["location"] = f"/api/orders/{outcome.order['id']}"
            return JSONResponse(outcome.order, status_code=outcome.status, headers=headers)
        assert outcome.error is not None
        return error_response(outcome.status, *outcome.error, headers=headers)

    @app.get("/api/orders")
    async def list_orders(
        user: User = Depends(scope_required("shop/orders.read")), limit: int = Query(20, ge=1, le=100)
    ) -> dict[str, Any]:
        return {"items": [to_api(o) for o in await deps.repo.list_for_user(user.sub, limit)]}

    @app.get("/api/orders/{order_id}")
    async def get_order(order_id: str, user: User = Depends(scope_required("shop/orders.read"))) -> dict[str, Any]:
        # Not a UUID, not found, or someone else's: all the same 404, so the API
        # never reveals which order IDs exist.
        found = await deps.repo.get_for_user(user.sub, uuid.UUID(order_id)) if UUID_TEXT.fullmatch(order_id) else None
        if found is None:
            raise ApiError(404, "NOT_FOUND", "order not found")
        return to_api(found)

    return app


def _idempotency_key(raw: str | None) -> uuid.UUID:
    if not raw:
        raise ApiError(400, "VALIDATION_FAILED", "the Idempotency-Key header is required (a fresh UUID per new order)")
    if not UUID_TEXT.fullmatch(raw):
        raise ApiError(400, "VALIDATION_FAILED", "Idempotency-Key must be a UUID")
    return uuid.UUID(raw)


def _first_error(errors: Any) -> str:
    """"items.0.quantity: Input should be less than or equal to 99" — names the
    field and the rule, never echoes the input value."""
    first = list(errors)[0]
    where = ".".join(str(p) for p in first.get("loc", ()) if p not in ("body", "query", "path"))
    return f"{where}: {first['msg']}" if where else str(first["msg"])


class RequestContext:
    """Plain ASGI middleware (it wraps everything, including error handling):
    request ID in and out, the request's server span, nosniff, body size limit,
    one access-log line and the HTTP metrics per request, and a 500 for any crash."""

    def __init__(self, app: Any, log: Log, metrics: Metrics, tracer: Tracer) -> None:
        self.app, self.log, self.metrics, self.tracer = app, log, metrics, tracer

    def _server_span(self, scope: dict[str, Any], rid: str) -> Any:
        """The request's span, continuing the caller's trace (`traceparent`). Probes get none."""
        if scope["path"] in UNTRACED_PATHS:
            return nullcontext(None)
        carrier = {k.decode("latin-1"): v.decode("latin-1") for k, v in scope["headers"]}
        return self.tracer.start_as_current_span(
            scope["method"],
            context=extract(carrier),
            kind=SpanKind.SERVER,
            attributes={"http.request.method": scope["method"], "url.path": scope["path"], "request_id": rid},
            record_exception=False,  # crashes are logged below; the span just gets an error status
            set_status_on_exception=False,
        )

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = dict(scope["headers"])
        rid = headers.get(b"x-request-id", b"").decode("latin-1")
        if not VALID_REQUEST_ID.fullmatch(rid):
            rid = str(uuid.uuid4())
        rid_token, uid_token = request_id_var.set(rid), user_id_var.set(None)
        start = time.perf_counter()
        status, started = 500, False

        async def send_with_headers(message: dict[str, Any]) -> None:
            nonlocal status, started
            if message["type"] == "http.response.start":
                status, started = message["status"], True
                message["headers"] = [
                    *message.get("headers", []),
                    (b"x-request-id", rid.encode()),
                    (b"x-content-type-options", b"nosniff"),
                ]
            await send(message)

        received = 0

        async def limited_receive() -> dict[str, Any]:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > MAX_BODY_BYTES:
                    raise BodyTooLarge()  # also catches bodies without a Content-Length
            return message

        with self._server_span(scope, rid) as span:
            try:
                length = headers.get(b"content-length")
                if length is not None and (not length.isdigit() or int(length) > MAX_BODY_BYTES):
                    await _send_error(send_with_headers, 413, "PAYLOAD_TOO_LARGE", "request body too large")
                else:
                    await self.app(scope, limited_receive, send_with_headers)
            except Exception as err:  # noqa: BLE001: a crash anywhere becomes a logged 500
                # The details go to the log only; the caller learns nothing about internals.
                self.log.error("unhandled error", exc=err)
                if not started:
                    await _send_error(send_with_headers, 500, "INTERNAL", "internal error")
            finally:
                route = f"{scope['method']} {scope['route'].path}" if scope.get("route") is not None else "unmatched"
                elapsed = time.perf_counter() - start
                self.metrics.requests.labels(route=route, code=str(status)).inc()
                self.metrics.duration.labels(route=route).observe(elapsed)
                if span is not None:
                    span.update_name(route)  # the route pattern is only known after routing
                    span.set_attributes({"http.route": route, "http.response.status_code": status})
                    if status >= 500:
                        mark_error(span, f"HTTP {status}")
                # Still inside the span, so the access line carries trace_id too.
                line = self.log.debug if route in QUIET_ROUTES else self.log.info
                line("request", method=scope["method"], route=route, status=status, duration_ms=round(elapsed * 1000))
                request_id_var.reset(rid_token)
                user_id_var.reset(uid_token)


async def _send_error(send: Any, status: int, code: str, message: str) -> None:
    body = json.dumps({"error": {"code": code, "message": message, "requestId": request_id_var.get()}}).encode()
    await send({"type": "http.response.start", "status": status,
                "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
    await send({"type": "http.response.body", "body": body})
