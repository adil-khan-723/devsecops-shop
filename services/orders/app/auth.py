"""JWT verification, the same rules as products (services/products/src/auth.js).

API Gateway's Cognito authorizer already checked the token and its scope; the
service checks again (defence in depth). A valid token is a Cognito-style
ACCESS token: RS256 signature by a key from the JWKS URL, "iss" equal to
JWT_ISSUER, not expired (30 s tolerance), token_use "access", client_id in
JWT_CLIENT_IDS (access tokens have no "aud").
"""

from __future__ import annotations

import asyncio
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

import httpx2
import jwt
from fastapi import Request

from app.config import AuthConfig
from app.errors import ApiError
from app.log import Log, user_id_var


@dataclass(frozen=True)
class User:
    sub: str
    client_id: str
    scopes: frozenset[str]


class BadToken(Exception):
    """The caller's problem: 401."""


class AuthUnavailable(Exception):
    """Our problem (the IdP's keys can't be fetched): 503, not 401."""


KeyResolver = Callable[[str], Awaitable[Any]]  # token -> public key that should have signed it


class RemoteKeys:
    """The IdP's public keys, fetched from its JWKS URL and cached.

    - Refetched every 10 minutes, to pick up key rotation.
    - A token with an unknown key ID ("kid") triggers a refetch, but at most
      once every 30 s. Otherwise anyone could send tokens with random kids and
      make us hammer the IdP.
    - If a refetch fails, the keys we already have stay in use.
    """

    def __init__(self, url: str, http: httpx2.AsyncClient, *, max_age: float = 600, cooldown: float = 30) -> None:
        self._url, self._http, self._max_age, self._cooldown = url, http, max_age, cooldown
        self._keys: dict[str, Any] = {}
        self._fetched_at = float("-inf")  # last successful fetch
        self._tried_at = float("-inf")  # last attempt
        self._lock = asyncio.Lock()  # one fetch at a time, even under load

    async def __call__(self, token: str) -> Any:
        try:
            kid = jwt.get_unverified_header(token).get("kid")
        except jwt.DecodeError as err:
            raise BadToken(f"not a JWT: {err}") from None
        if not isinstance(kid, str):
            raise BadToken("token has no key ID (kid)")

        now = time.monotonic()
        stale = now - self._fetched_at > self._max_age
        if (kid not in self._keys or stale) and now - self._tried_at > self._cooldown:
            async with self._lock:
                if now - self._tried_at > self._cooldown:  # another request may have just fetched
                    await self._fetch()
        if kid in self._keys:
            return self._keys[kid]
        if not self._keys:
            raise AuthUnavailable("no signing keys could be fetched from the JWKS URL")
        raise BadToken("no key matches the token's key ID")

    async def _fetch(self) -> None:
        self._tried_at = time.monotonic()
        try:
            resp = await self._http.get(self._url, timeout=2.0)
            resp.raise_for_status()
            jwks = jwt.PyJWKSet.from_dict(resp.json())
        except (httpx2.HTTPError, ValueError, jwt.PyJWKSetError):
            return  # keep the keys we have; __call__ decides 401 vs 503
        self._keys = {k.key_id: k.key for k in jwks.keys if k.key_id}
        self._fetched_at = self._tried_at


def make_verifier(cfg: AuthConfig, keys: KeyResolver) -> Callable[[str], Awaitable[User]]:
    async def verify(token: str) -> User:
        key = await keys(token)
        try:
            claims = jwt.decode(
                token,
                key,
                algorithms=["RS256"],  # never "none", never HS256
                issuer=cfg.issuer,
                leeway=30,
                options={"require": ["exp", "iss", "sub", "token_use", "client_id"], "verify_aud": False},
            )
        except jwt.InvalidTokenError as err:
            raise BadToken(str(err)) from None
        if claims["token_use"] != "access":
            raise BadToken(f'token_use is "{claims["token_use"]}", expected "access"')
        if claims["client_id"] not in cfg.client_ids:
            raise BadToken("token was issued to an unknown client")
        scope = claims.get("scope")
        return User(
            sub=str(claims["sub"]),
            client_id=str(claims["client_id"]),
            scopes=frozenset(scope.split()) if isinstance(scope, str) else frozenset(),
        )

    return verify


_BEARER = re.compile(r"Bearer ([A-Za-z0-9._~+/=-]+)", re.IGNORECASE)


async def authenticate(request: Request, scope: str) -> User:
    """The caller, if the token is valid and has `scope`. Otherwise raises ApiError.
      401 = "who are you?" (log in again)   403 = "I know you, but no"   503 = can't check right now
    """
    log: Log = request.app.state.log
    match = _BEARER.fullmatch(request.headers.get("authorization", ""))
    if not match:
        raise ApiError(401, "UNAUTHORIZED", "missing or malformed bearer token", {"www-authenticate": "Bearer"})
    try:
        user = await request.app.state.verify(match[1])
    except BadToken as err:
        # The reason only goes to the log: telling a forger what was wrong helps the forger.
        log.info("rejected token", reason=str(err))
        raise ApiError(401, "UNAUTHORIZED", "invalid or expired token", {"www-authenticate": 'Bearer error="invalid_token"'}) from None
    except AuthUnavailable as err:
        log.error("cannot verify tokens: identity provider unreachable?", reason=str(err))
        raise ApiError(503, "AUTH_UNAVAILABLE", "cannot verify the token right now, try again shortly") from None

    user_id_var.set(user.sub)  # every later log line for this request names the user
    if scope not in user.scopes:
        log.info("forbidden: missing scope", required_scope=scope)
        raise ApiError(403, "FORBIDDEN", "not allowed")
    return user
