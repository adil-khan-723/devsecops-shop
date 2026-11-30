"""Starts the service: builds everything, runs uvicorn, shuts down gracefully."""

from __future__ import annotations

import os
import signal
import sys
import threading
from collections.abc import Mapping
from types import FrameType

import httpx2
import uvicorn

from app.api import Deps, State, create_app
from app.auth import RemoteKeys, make_verifier
from app.clients import PaymentsClient, ProductsClient
from app.config import Config, ConfigError, load_config
from app.db import OrdersRepo, create_pool
from app.log import Log, setup_logging
from app.metrics import create_metrics
from app.service import OrderService
from app.tracing import create_tracer_provider


class DrainingServer(uvicorn.Server):
    """uvicorn, with the same three-step graceful shutdown as the other services:
      1. on SIGTERM, report "not ready" so Kubernetes / the load balancer stop sending traffic;
      2. wait SHUTDOWN_DRAIN_SECONDS for that to reach them;
      3. then let uvicorn stop: no new connections, in-flight requests finish.
    Stock uvicorn skips steps 1-2, and re-raises the signal after stopping, so the
    process would end "killed by SIGTERM" (exit 143) instead of exiting 0.
    """

    def __init__(self, config: uvicorn.Config, *, state: State, log: Log, cfg: Config) -> None:
        super().__init__(config)
        self._state, self._log, self._cfg = state, log, cfg
        self._stopping = False

    async def startup(self, sockets=None) -> None:  # type: ignore[no-untyped-def]
        await super().startup(sockets)
        if self.should_exit:  # startup failed
            return
        self._state.ready = True
        db = self._cfg.db
        self._log.info(
            "started",
            port=self._cfg.port,
            db={"host": db.host, "port": db.port, "database": db.database, "user": db.user,  # never the password
                "auth_mode": db.auth_mode, "ssl_mode": db.ssl_mode},
            products_url=self._cfg.products_url,
            payments_url=self._cfg.payments_url,
        )

    def handle_exit(self, sig: int, frame: FrameType | None) -> None:
        if self._stopping:  # a second signal: stop now, skip the rest of the drain
            self.should_exit = True
            return
        self._stopping = True
        self._state.ready = False
        self._log.info("shutdown signal received", signal=signal.Signals(sig).name, drain_seconds=self._cfg.shutdown_drain_seconds)
        timer = threading.Timer(self._cfg.shutdown_drain_seconds, self._stop)
        timer.daemon = True
        timer.start()

    def _stop(self) -> None:
        self.should_exit = True  # uvicorn checks this flag ~10 times a second


def run(env: Mapping[str, str] = os.environ) -> int:
    try:
        cfg = load_config(env)
    except ConfigError as err:
        print(f"orders: {err}", file=sys.stderr)
        return 1
    log = setup_logging(cfg.log_level)

    # One HTTP client (connection pool) for products, payments and the JWKS URL.
    # trust_env=False: ignore HTTP_PROXY & co., so no environment variable can
    # silently route our calls through someone's proxy.
    http = httpx2.AsyncClient(trust_env=False, follow_redirects=False, limits=httpx2.Limits(max_connections=50))
    tracer_provider = create_tracer_provider(env)
    tracer = tracer_provider.get_tracer("orders")
    iam_token = None
    if cfg.db.auth_mode == "iam":
        from app.iam import rds_token_source

        iam_token = rds_token_source(cfg.db)
    pool = create_pool(cfg.db, iam_token)
    repo = OrdersRepo(pool, tracer)
    metrics = create_metrics()
    service = OrderService(
        repo,
        ProductsClient(http, cfg.products_url, cfg.products_timeout_ms, tracer),
        PaymentsClient(http, cfg.payments_url, cfg.payments_timeout_ms, tracer),
        metrics,
        log,
    )

    async def startup() -> None:
        # Don't wait for the database: the service starts even if Postgres is
        # down, and /readyz says "not ready" until it's reachable.
        await pool.open(wait=False)

    async def shutdown() -> None:
        await pool.close()
        await http.aclose()

    state = State()
    deps = Deps(repo=repo, service=service, verify=make_verifier(cfg.auth, RemoteKeys(cfg.auth.jwks_url, http)),
                startup=startup, shutdown=shutdown)
    app = create_app(log, deps, metrics, state=state, tracer=tracer)
    server = DrainingServer(
        uvicorn.Config(
            app,
            host="0.0.0.0",  # every interface: "localhost" would be unreachable from outside the container
            port=cfg.port,
            log_config=None,  # keep our JSON logging
            access_log=False,  # we write one access line per request ourselves
            server_header=False,  # don't advertise "uvicorn" to scanners
            timeout_graceful_shutdown=35,  # in-flight requests (payments can take up to 30 s) get to finish
            lifespan="on",
        ),
        state=state,
        log=log,
        cfg=cfg,
    )
    server.run()
    # Send the spans still waiting in the batch, so the last requests' traces aren't lost.
    tracer_provider.shutdown()
    if not server.started:
        return 1
    log.info("stopped cleanly")
    return 0
