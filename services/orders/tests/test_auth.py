"""Token checks (the same attacks as products' tests) and the JWKS key cache."""

from __future__ import annotations

import asyncio
import json
import time

import httpx2
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

from app.auth import AuthUnavailable, BadToken, RemoteKeys
from conftest import ORDER_HEADERS_CT, bearer, order_headers

ORDER = json.dumps({"items": [{"productId": "kb-01", "quantity": 1}]})


def post(h, headers):
    return h.client.post("/api/orders", content=ORDER, headers={**ORDER_HEADERS_CT, **headers})


class TestUnauthorized:
    def test_no_token(self, make_app):
        res = post(make_app(), {})
        assert res.status_code == 401
        assert res.headers["www-authenticate"] == "Bearer"

    def test_not_bearer(self, make_app):
        assert post(make_app(), {"authorization": "Basic b2dneTpwdw=="}).status_code == 401

    @pytest.mark.parametrize(
        "make_token",
        [
            pytest.param(lambda t: "not.a.jwt", id="garbage"),
            pytest.param(lambda t: t.sign(exp=int(time.time()) - 120), id="expired"),
            pytest.param(lambda t: t.sign(iss="https://evil.test/pool"), id="other-issuer"),
            pytest.param(lambda t: t.sign(key=rsa.generate_private_key(public_exponent=65537, key_size=2048)), id="foreign-key"),
            pytest.param(lambda t: t.sign(key="a-guessable-secret-of-32-bytes-ok!", alg="HS256"), id="hs256"),
            pytest.param(lambda t: t.sign(token_use="id"), id="id-token"),
            pytest.param(lambda t: t.sign(token_use=None), id="no-token-use"),
            pytest.param(lambda t: t.sign(client_id="someone-elses-app"), id="unknown-client"),
            pytest.param(lambda t: t.sign(sub=None), id="no-sub"),
        ],
    )
    def test_bad_tokens_401_reason_only_logged(self, make_app, tokens, make_token):
        h = make_app()
        res = post(h, order_headers(make_token(tokens)))
        assert res.status_code == 401
        assert res.json()["error"]["message"] == "invalid or expired token"
        assert len(h.log_lines("rejected token")) == 1
        assert h.services.calls == [] and h.repo.rows == []

    def test_alg_none(self, make_app):
        import base64

        b64 = lambda o: base64.urlsafe_b64encode(json.dumps(o).encode()).rstrip(b"=").decode()  # noqa: E731
        token = f"{b64({'alg': 'none', 'kid': 'test-key'})}.{b64({'iss': 'https://issuer.test/pool', 'sub': 'x', 'exp': 9999999999})}."
        assert post(make_app(), bearer(token)).status_code == 401


class TestForbiddenAndUnavailable:
    def test_missing_scope_403_with_user_in_log(self, make_app, tokens):
        h = make_app()
        res = post(h, order_headers(tokens.sign(scope="openid shop/orders.read")))
        assert res.status_code == 403
        [line] = h.log_lines("forbidden: missing scope")
        assert line["user_id"] == "oggy-customer-sub"
        assert line["required_scope"] == "shop/orders.write"

    def test_partner_token_cannot_order(self, make_app, tokens):
        h = make_app()
        res = post(h, order_headers(tokens.sign(sub="partner-client", client_id="partner-client", scope="shop/partner.read")))
        assert res.status_code == 403

    def test_idp_unreachable_is_503_not_401(self, make_app, tokens):
        async def down(token):
            raise AuthUnavailable("no signing keys could be fetched")

        h = make_app(keys=down)
        res = post(h, order_headers(tokens.sign()))
        assert res.status_code == 503
        assert res.json()["error"]["code"] == "AUTH_UNAVAILABLE"


class TestRemoteKeys:
    """The JWKS cache, against a fake IdP that counts how often it's asked."""

    def _idp(self, tokens, *, up=True):
        state = {"fetches": 0, "up": up}

        def handler(request):
            state["fetches"] += 1
            if not state["up"]:
                return httpx2.Response(503)
            return httpx2.Response(200, json={"keys": [tokens.jwk]})

        return httpx2.AsyncClient(transport=httpx2.MockTransport(handler)), state

    def test_fetches_once_and_caches(self, tokens):
        http, idp = self._idp(tokens)
        keys = RemoteKeys("https://idp.test/jwks", http)

        async def go():
            for _ in range(5):
                await keys(tokens.sign())

        asyncio.run(go())
        assert idp["fetches"] == 1

    def test_unknown_kid_refetches_at_most_once_per_cooldown(self, tokens):
        http, idp = self._idp(tokens)
        keys = RemoteKeys("https://idp.test/jwks", http, cooldown=30)

        async def go():
            await keys(tokens.sign())  # first fetch
            for i in range(10):  # an attacker sending random key IDs
                with pytest.raises(BadToken):
                    await keys(tokens.sign(kid=f"random-{i}"))

        asyncio.run(go())
        assert idp["fetches"] == 1, "random kids did not make us hammer the IdP"

    def test_idp_down_from_the_start_503(self, tokens):
        http, _ = self._idp(tokens, up=False)
        keys = RemoteKeys("https://idp.test/jwks", http)
        with pytest.raises(AuthUnavailable):
            asyncio.run(keys(tokens.sign()))

    def test_idp_goes_down_later_known_keys_keep_working(self, tokens):
        http, idp = self._idp(tokens)
        keys = RemoteKeys("https://idp.test/jwks", http, max_age=0, cooldown=0)

        async def go():
            await keys(tokens.sign())
            idp["up"] = False
            return await keys(tokens.sign())  # refetch fails, cached key still used

        assert asyncio.run(go()) is not None

    def test_token_without_kid(self, tokens):
        http, _ = self._idp(tokens)
        import jwt as pyjwt

        token = pyjwt.encode({"sub": "x"}, tokens.private_key, algorithm="RS256")
        with pytest.raises(BadToken, match="no key ID"):
            asyncio.run(RemoteKeys("https://idp.test/jwks", http)(token))
