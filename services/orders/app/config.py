"""Configuration: everything the service reads from its environment.

Same rules as the other services: invalid values stop the service at startup
("fail fast") with a clear message, an empty variable counts as "not set", and
secrets come from <NAME>_FILE (a mounted secret) or <NAME>, never both.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from collections.abc import Mapping
from urllib.parse import urlparse

LOG_LEVELS = ("debug", "info", "warn", "error")


class ConfigError(Exception):
    """A setting is missing or invalid."""


@dataclass(frozen=True)
class DbConfig:
    host: str
    port: int
    database: str
    user: str
    password: str

    def __repr__(self) -> str:  # never print the password, even by accident
        return f"DbConfig(host={self.host!r}, port={self.port}, database={self.database!r}, user={self.user!r})"


@dataclass(frozen=True)
class AuthConfig:
    issuer: str
    jwks_url: str
    client_ids: tuple[str, ...]


@dataclass(frozen=True)
class Config:
    port: int
    log_level: str
    shutdown_drain_seconds: int
    db: DbConfig
    auth: AuthConfig
    products_url: str
    payments_url: str
    products_timeout_ms: int
    payments_timeout_ms: int


def load_config(env: Mapping[str, str]) -> Config:
    log_level = "info"
    if env.get("LOG_LEVEL"):
        log_level = env["LOG_LEVEL"].lower()
        if log_level not in LOG_LEVELS:
            raise ConfigError(f'LOG_LEVEL must be debug, info, warn or error, got "{env["LOG_LEVEL"]}"')

    return Config(
        port=parse_port(env),
        log_level=log_level,
        shutdown_drain_seconds=_int(env, "SHUTDOWN_DRAIN_SECONDS", 3, 0, 60),
        db=DbConfig(
            host=env.get("DB_HOST") or "localhost",
            port=_int(env, "DB_PORT", 5432, 1, 65535),
            database=env.get("DB_NAME") or "orders",
            user=env.get("DB_USER") or "orders_app",  # the app role, never the owner
            password=_secret(env, "DB_PASSWORD"),
        ),
        auth=_auth(env),
        # Other services, by their in-cluster (or compose) names.
        products_url=_url(env, "PRODUCTS_URL", "http://products:8080", base=True),
        payments_url=_url(env, "PAYMENTS_URL", "http://payments:8080", base=True),
        # How long to wait for them. payments must answer within 3 s by default,
        # so PAYMENTS_LATENCY_MS=5000 (the slow-dependency demo) ends in a 504.
        products_timeout_ms=_int(env, "PRODUCTS_TIMEOUT_MS", 2000, 100, 30000),
        payments_timeout_ms=_int(env, "PAYMENTS_TIMEOUT_MS", 3000, 100, 30000),
    )


def parse_port(env: Mapping[str, str]) -> int:
    """Just PORT. The healthcheck needs nothing else (and no secrets)."""
    return _int(env, "PORT", 8080, 1, 65535)


def _auth(env: Mapping[str, str]) -> AuthConfig:
    """Who issues the tokens we accept (see services/products/src/config.js for the same rules)."""
    if not env.get("JWT_ISSUER"):
        raise ConfigError("JWT_ISSUER must be set (the token issuer URL)")
    issuer = _url(env, "JWT_ISSUER", None)
    jwks_url = _url(env, "JWT_JWKS_URL", issuer.rstrip("/") + "/.well-known/jwks.json")
    client_ids = tuple(s.strip() for s in env.get("JWT_CLIENT_IDS", "").split(",") if s.strip())
    if not client_ids:
        raise ConfigError("JWT_CLIENT_IDS must list at least one app client ID")
    return AuthConfig(issuer=issuer, jwks_url=jwks_url, client_ids=client_ids)


def _int(env: Mapping[str, str], name: str, default: int, lo: int, hi: int) -> int:
    raw = env.get(name)
    if not raw:
        return default
    # Digits only: int() alone would accept " 80", "+80" or "8_0".
    if not re.fullmatch(r"\d+", raw) or not lo <= int(raw) <= hi:
        raise ConfigError(f'{name} must be {lo}-{hi}, got "{raw}"')
    return int(raw)


def _url(env: Mapping[str, str], name: str, default: str | None, *, base: bool = False) -> str:
    """An http(s) URL. base=True: a base URL that paths get appended to, so a
    trailing "/" is removed. (Never for JWT_ISSUER: it must match "iss" exactly.)"""
    raw = env.get(name) or default
    if raw is None:
        raise ConfigError(f"{name} must be set")
    parsed = urlparse(raw)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ConfigError(f'{name} must be an http(s) URL, got "{raw}"')
    return raw.rstrip("/") if base else raw


def _secret(env: Mapping[str, str], name: str) -> str:
    """A secret from <NAME>_FILE (preferred: a mounted secret) or <NAME>."""
    path, value = env.get(f"{name}_FILE"), env.get(name)
    if path and value:
        raise ConfigError(f"set {name}_FILE or {name}, not both")
    if path:
        try:
            with open(path, encoding="utf-8") as f:
                content = f.read()
        except OSError as err:
            raise ConfigError(f'{name}_FILE: cannot read "{path}" ({type(err).__name__})') from None
        content = content.removesuffix("\n").removesuffix("\r")  # `echo` adds a newline; keep everything else
        if not content:
            raise ConfigError(f'{name}_FILE: "{path}" is empty')
        return content
    if value:
        return value
    raise ConfigError(f"{name}_FILE or {name} must be set")
