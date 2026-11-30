"""Calls to the other services: products (prices) and payments (charges).

Each call has its own timeout, and passes X-Request-Id on, so one request ID
ties together the log lines of orders, products and payments. The user's token
is NOT forwarded: the products read is public and payments is internal, so
neither needs it (least privilege).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from uuid import UUID

import httpx2

from app.log import request_id_var


class DependencyTimeout(Exception):
    """The other service didn't answer in time (-> 504)."""


class DependencyError(Exception):
    """The other service answered with an error or nonsense (-> 502)."""


@dataclass(frozen=True)
class Product:
    id: str
    name: str
    price_cents: int


@dataclass(frozen=True)
class Charge:
    status: str  # approved | declined
    charge_id: str
    decline_reason: str | None


def _headers() -> dict[str, str]:
    rid = request_id_var.get()
    return {"x-request-id": rid} if rid else {}


class ProductsClient:
    def __init__(self, http: httpx2.AsyncClient, base_url: str, timeout_ms: int) -> None:
        self._http, self._base, self._timeout = http, base_url, timeout_ms / 1000

    async def get(self, product_id: str) -> Product | None:
        """The product with its current price, or None if it doesn't exist."""
        try:
            resp = await self._http.get(f"{self._base}/api/products/{product_id}", headers=_headers(), timeout=self._timeout)
        except httpx2.TimeoutException:
            raise DependencyTimeout(f"products did not answer within {self._timeout:g} s") from None
        except httpx2.HTTPError as err:
            raise DependencyError(f"products unreachable: {type(err).__name__}") from None
        if resp.status_code == 404:
            return None
        if resp.status_code != 200:
            raise DependencyError(f"products answered {resp.status_code}")
        try:
            data = resp.json()
            price = data["priceCents"]
            # Trust, but verify: a price must be a positive whole number of cents.
            if not isinstance(price, int) or isinstance(price, bool) or price < 1 or data["id"] != product_id:
                raise ValueError("bad product data")
            return Product(id=data["id"], name=str(data["name"]), price_cents=price)
        except (ValueError, KeyError, TypeError):
            raise DependencyError("products answered with unexpected data") from None


_CHARGE_STATUSES = {"approved", "declined"}
_DECLINE_REASON = re.compile(r"[a-z_]{1,40}")


class PaymentsClient:
    def __init__(self, http: httpx2.AsyncClient, base_url: str, timeout_ms: int) -> None:
        self._http, self._base, self._timeout = http, base_url, timeout_ms / 1000

    async def charge(self, *, order_id: UUID, amount_cents: int, customer_id: str) -> Charge:
        body = {"orderId": str(order_id), "amountCents": amount_cents, "currency": "USD", "customerId": customer_id}
        try:
            resp = await self._http.post(f"{self._base}/internal/charge", json=body, headers=_headers(), timeout=self._timeout)
        except httpx2.TimeoutException:
            raise DependencyTimeout(f"payments did not answer within {self._timeout:g} s") from None
        except httpx2.HTTPError as err:
            raise DependencyError(f"payments unreachable: {type(err).__name__}") from None
        if resp.status_code != 200:
            raise DependencyError(f"payments answered {resp.status_code}")
        try:
            data = resp.json()
            if data["status"] not in _CHARGE_STATUSES or data["orderId"] != str(order_id) or not data["chargeId"]:
                raise ValueError("bad charge data")
            reason = data.get("declineReason")
            if reason is not None and not _DECLINE_REASON.fullmatch(reason):
                raise ValueError("bad decline reason")
            return Charge(status=data["status"], charge_id=str(data["chargeId"]), decline_reason=reason)
        except (ValueError, KeyError, TypeError):
            raise DependencyError("payments answered with unexpected data") from None
