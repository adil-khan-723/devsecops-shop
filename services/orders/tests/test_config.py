from __future__ import annotations

import pytest

from app.config import ConfigError, load_config, parse_port
from conftest import REQUIRED_ENV


def test_defaults():
    cfg = load_config(REQUIRED_ENV)
    assert cfg.port == 8080
    assert cfg.log_level == "info"
    assert cfg.shutdown_drain_seconds == 3
    assert (cfg.db.host, cfg.db.port, cfg.db.database, cfg.db.user) == ("localhost", 5432, "orders", "orders_app")
    assert cfg.products_url == "http://products:8080"
    assert cfg.payments_url == "http://payments:8080"
    assert (cfg.products_timeout_ms, cfg.payments_timeout_ms) == (2000, 3000)
    assert cfg.auth.jwks_url == "https://issuer.test/pool/.well-known/jwks.json"
    assert cfg.auth.client_ids == ("frontend-client", "partner-client")


def test_reads_valid_values():
    cfg = load_config({
        **REQUIRED_ENV, "PORT": "9090", "LOG_LEVEL": "DEBUG", "DB_HOST": "postgres", "DB_PORT": "6543",
        "PRODUCTS_URL": "http://products.shop:8080/", "PAYMENTS_TIMEOUT_MS": "500", "JWT_JWKS_URL": "http://idp:8080/default/jwks",
    })
    assert (cfg.port, cfg.log_level, cfg.db.host, cfg.db.port) == (9090, "debug", "postgres", 6543)
    assert cfg.products_url == "http://products.shop:8080", "trailing slash removed from base URLs"
    assert cfg.payments_timeout_ms == 500
    assert cfg.auth.jwks_url == "http://idp:8080/default/jwks"


def test_empty_means_not_set():
    assert load_config({**REQUIRED_ENV, "PORT": "", "LOG_LEVEL": ""}).port == 8080


def test_frozen():
    cfg = load_config(REQUIRED_ENV)
    with pytest.raises(AttributeError):
        cfg.port = 1  # type: ignore[misc]


def test_password_never_in_repr():
    assert "test-only" not in repr(load_config(REQUIRED_ENV))


@pytest.mark.parametrize(
    ("name", "value", "message"),
    [
        ("PORT", "0", r'PORT must be 1-65535, got "0"'),
        ("PORT", " 80", "PORT must be 1-65535"),
        ("PORT", "+80", "PORT must be 1-65535"),
        ("PORT", "8_0", "PORT must be 1-65535"),
        ("LOG_LEVEL", "verbose", 'LOG_LEVEL must be debug, info, warn or error, got "verbose"'),
        ("SHUTDOWN_DRAIN_SECONDS", "61", "SHUTDOWN_DRAIN_SECONDS must be 0-60"),
        ("PAYMENTS_TIMEOUT_MS", "50", "PAYMENTS_TIMEOUT_MS must be 100-30000"),
        ("PRODUCTS_URL", "products:8080", "PRODUCTS_URL must be an http"),
        ("JWT_ISSUER", "ftp://x.test", "JWT_ISSUER must be an http"),
        ("JWT_JWKS_URL", "file:///etc/passwd", "JWT_JWKS_URL must be an http"),
        ("JWT_CLIENT_IDS", " , ", "JWT_CLIENT_IDS must list at least one"),
    ],
)
def test_fails_fast(name, value, message):
    with pytest.raises(ConfigError, match=message):
        load_config({**REQUIRED_ENV, name: value})


def test_required_settings():
    with pytest.raises(ConfigError, match="JWT_ISSUER must be set"):
        load_config({"DB_PASSWORD": "x", "JWT_CLIENT_IDS": "a"})
    with pytest.raises(ConfigError, match="DB_PASSWORD_FILE or DB_PASSWORD must be set"):
        load_config({"JWT_ISSUER": "https://i.test", "JWT_CLIENT_IDS": "a"})


class TestPasswordFile:
    def test_from_a_file_one_trailing_newline_removed(self, tmp_path):
        f = tmp_path / "pw"
        f.write_text(" s3cret \n")
        env = {k: v for k, v in REQUIRED_ENV.items() if k != "DB_PASSWORD"}
        assert load_config({**env, "DB_PASSWORD_FILE": str(f)}).db.password == " s3cret "

    def test_both_set_is_an_error(self, tmp_path):
        f = tmp_path / "pw"
        f.write_text("x")
        with pytest.raises(ConfigError, match="not both"):
            load_config({**REQUIRED_ENV, "DB_PASSWORD_FILE": str(f)})

    def test_missing_or_empty_file(self, tmp_path):
        env = {k: v for k, v in REQUIRED_ENV.items() if k != "DB_PASSWORD"}
        with pytest.raises(ConfigError, match="cannot read"):
            load_config({**env, "DB_PASSWORD_FILE": str(tmp_path / "nope")})
        (tmp_path / "empty").write_text("\n")
        with pytest.raises(ConfigError, match="is empty"):
            load_config({**env, "DB_PASSWORD_FILE": str(tmp_path / "empty")})


def test_parse_port_needs_no_secrets():
    assert parse_port({}) == 8080
    assert parse_port({"PORT": "9000"}) == 9000
