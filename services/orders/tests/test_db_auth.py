"""Database auth modes (password / iam) and TLS (verify-full), like RDS.

The config rules run everywhere; the connection tests need the TLS-enabled
Postgres from scripts/with-test-deps.sh (its certificate is for "localhost" only)."""

from __future__ import annotations

import asyncio
import os
import re
from dataclasses import replace

import psycopg
import pytest

from app.config import ConfigError, DbConfig, load_config
from app.db import create_pool
from conftest import REQUIRED_ENV

AUTH = {k: v for k, v in REQUIRED_ENV.items() if k != "DB_PASSWORD"}


@pytest.fixture
def ca(tmp_path):
    f = tmp_path / "ca.pem"
    f.write_text("-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n")
    return str(f)


class TestConfig:
    def test_iam_mode_has_no_password(self, ca):
        db = load_config({**AUTH, "DB_AUTH_MODE": "iam", "AWS_REGION": "ap-south-1", "DB_SSL_MODE": "verify-full", "DB_SSL_ROOT_CERT_FILE": ca}).db
        assert (db.auth_mode, db.password, db.region, db.ssl_mode, db.ssl_root_cert) == ("iam", None, "ap-south-1", "verify-full", ca)

    def test_iam_refuses_a_leftover_password(self, ca):
        with pytest.raises(ConfigError, match="must not be set with DB_AUTH_MODE=iam"):
            load_config({**REQUIRED_ENV, "DB_AUTH_MODE": "iam", "AWS_REGION": "x", "DB_SSL_MODE": "verify-full", "DB_SSL_ROOT_CERT_FILE": ca})

    @pytest.mark.parametrize(
        ("extra", "message"),
        [
            ({"DB_SSL_MODE": "verify-full"}, "AWS_REGION must be set"),
            ({"AWS_REGION": "ap-south-1"}, "needs DB_SSL_MODE=verify-full"),
        ],
    )
    def test_iam_needs_region_and_tls(self, ca, extra, message):
        with pytest.raises(ConfigError, match=message):
            load_config({**AUTH, "DB_AUTH_MODE": "iam", "DB_SSL_ROOT_CERT_FILE": ca, **extra})

    def test_verify_full_needs_a_readable_pem(self, tmp_path):
        with pytest.raises(ConfigError, match="DB_SSL_ROOT_CERT_FILE must be set"):
            load_config({**REQUIRED_ENV, "DB_SSL_MODE": "verify-full"})
        with pytest.raises(ConfigError, match="cannot read"):
            load_config({**REQUIRED_ENV, "DB_SSL_MODE": "verify-full", "DB_SSL_ROOT_CERT_FILE": str(tmp_path / "nope")})
        (tmp_path / "x").write_text("hello")
        with pytest.raises(ConfigError, match="not a PEM certificate"):
            load_config({**REQUIRED_ENV, "DB_SSL_MODE": "verify-full", "DB_SSL_ROOT_CERT_FILE": str(tmp_path / "x")})

    @pytest.mark.parametrize(("name", "value"), [("DB_AUTH_MODE", "IAM"), ("DB_SSL_MODE", "require")])
    def test_unknown_modes(self, name, value):
        with pytest.raises(ConfigError, match=f"{name} must be"):
            load_config({**REQUIRED_ENV, name: value})

    def test_iam_pool_without_token_source_is_refused(self, ca):
        db = DbConfig("h", 5432, "orders", "orders_app", None, auth_mode="iam", region="r", ssl_mode="verify-full", ssl_root_cert=ca)
        with pytest.raises(ValueError, match="needs an IAM token source"):
            create_pool(db)


class TestRealSigner:
    def test_token_is_a_15_minute_signed_url_for_this_user_and_host(self, monkeypatch):
        from app.iam import rds_token_source

        monkeypatch.setenv("AWS_ACCESS_KEY_ID", "test-not-a-real-key-id")
        monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "test-not-a-real-secret")
        db = DbConfig("shop.abc123.ap-south-1.rds.amazonaws.com", 5432, "orders", "orders_app", None, auth_mode="iam", region="ap-south-1")
        token = asyncio.run(rds_token_source(db)())
        assert token.startswith("shop.abc123.ap-south-1.rds.amazonaws.com:5432/?Action=connect&DBUser=orders_app&")
        assert "X-Amz-Expires=900" in token
        assert re.search(r"X-Amz-Credential=test-not-a-real-key-id%2F\d{8}%2Fap-south-1%2Frds-db%2Faws4_request", token)


needs_tls_db = pytest.mark.skipif(not os.environ.get("TEST_DB_CA_FILE"), reason="needs Postgres with TLS: run with scripts/with-test-deps.sh")


def _db(**overrides) -> DbConfig:
    base = DbConfig("localhost", int(os.environ.get("TEST_DB_PORT", "1")), "orders", "orders_app", os.environ.get("ORDERS_APP_PASSWORD"),
                    ssl_mode="verify-full", ssl_root_cert=os.environ.get("TEST_DB_CA_FILE"))
    return replace(base, **overrides)


async def _query(db: DbConfig, iam_token=None):
    pool = create_pool(db, iam_token)
    await pool.open(wait=True, timeout=5)
    try:
        async with pool.connection() as conn:
            cur = await conn.execute("SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()")
            return await cur.fetchone()
    finally:
        await pool.close()


async def _connect_once(db: DbConfig):
    """One connection attempt with exactly the settings the pool built (the
    pool itself would keep retrying a failure, which is right in production)."""
    pool = create_pool(db)
    conn = await psycopg.AsyncConnection.connect(pool.conninfo)
    await conn.close()


@needs_tls_db
class TestTls:
    def test_verify_full_with_the_right_ca_and_host(self):
        assert asyncio.run(_query(_db())) == (True, "TLSv1.3")

    def test_refuses_a_certificate_our_ca_did_not_sign(self):
        with pytest.raises(psycopg.OperationalError, match="certificate verify failed"):
            asyncio.run(_connect_once(_db(ssl_root_cert=os.environ["TEST_DB_WRONG_CA_FILE"])))

    def test_refuses_a_valid_certificate_for_another_host_name(self):
        with pytest.raises(psycopg.OperationalError, match="does not match host name"):
            asyncio.run(_connect_once(_db(host="127.0.0.1")))


@needs_tls_db
class TestIamTokenPerConnection:
    def test_every_new_connection_asks_for_a_fresh_token(self):
        calls = 0

        async def iam_token() -> str:
            # Locally there's no RDS: the "token" is the real password, which
            # proves the pool sends whatever the source returns, fresh each time.
            nonlocal calls
            calls += 1
            return os.environ["ORDERS_APP_PASSWORD"]

        async def go():
            pool = create_pool(_db(auth_mode="iam", password=None, region="ap-south-1"), iam_token)
            await pool.open(wait=True, timeout=5)  # min_size=1: one connection, one token
            try:
                assert calls == 1
                async with pool.connection() as a, pool.connection() as b:  # needs a second connection
                    await a.execute("SELECT 1")
                    await b.execute("SELECT 1")
                assert calls == 2
                async with pool.connection() as c:  # reuses one: no new token
                    await c.execute("SELECT 1")
                assert calls == 2
            finally:
                await pool.close()

        asyncio.run(go())
