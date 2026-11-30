"""Placing an order: the shop's core business flow.

  1. Same Idempotency-Key seen before?  Same body -> return the stored result
     (a retry never charges twice). Different body -> 409.
  2. Prices come from the products service, never from the client.
  3. Save the order as "pending" BEFORE charging. The database's UNIQUE
     (user_sub, idempotency_key) decides if two retries race each other.
  4. Charge, then record how it ended:
       approved -> paid (201)   declined -> payment_declined (402)
       payments too slow -> payment_error (504)   payments broken -> payment_error (502)
     The order is kept in every case, so "My Orders" shows what happened.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from dataclasses import dataclass
from typing import Any
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field

from app.auth import User
from app.clients import DependencyError, DependencyTimeout, PaymentsClient, ProductsClient
from app.db import Line, OrdersRepo, StoredOrder
from app.errors import ApiError
from app.log import Log
from app.metrics import Metrics

PRODUCT_ID = r"^[a-z0-9]+(-[a-z0-9]+)*$"


# The contract's OrderCreate. extra="forbid": unknown fields (say, a client
# sending "priceCents" or "status") are rejected. strict=True: no conversions,
# so "2" is not accepted as a quantity.
class OrderItemIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    productId: str = Field(pattern=PRODUCT_ID, min_length=2, max_length=32)
    quantity: int = Field(ge=1, le=99)


class OrderCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    items: list[OrderItemIn] = Field(min_length=1, max_length=20)


def request_hash(order: OrderCreate) -> str:
    """A fingerprint of the request body: same order -> same hash, whatever the
    key order or spacing in the JSON the client sent."""
    canonical = json.dumps(order.model_dump(), sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode()).hexdigest()


def to_api(order: StoredOrder) -> dict[str, Any]:
    """An order in the contract's shape (api/openapi.yaml, Order)."""
    return {
        "id": str(order.id),
        "status": order.status,
        "items": [
            {
                "productId": ln.product_id,
                "name": ln.name,
                "quantity": ln.quantity,
                "unitPriceCents": ln.unit_price_cents,
                "lineTotalCents": ln.line_total_cents,
            }
            for ln in order.items
        ],
        "totalCents": order.total_cents,
        "currency": order.currency,
        "createdAt": order.created_at.isoformat().replace("+00:00", "Z"),
    }


@dataclass(frozen=True)
class Outcome:
    """What to answer: an Order (201) or an Error, and whether it's a replay."""

    status: int
    order: dict[str, Any] | None = None
    error: tuple[str, str] | None = None  # (code, message)
    replayed: bool = False


class OrderService:
    def __init__(self, repo: OrdersRepo, products: ProductsClient, payments: PaymentsClient, metrics: Metrics, log: Log) -> None:
        self.repo, self.products, self.payments, self.metrics, self.log = repo, products, payments, metrics, log

    async def place(self, user: User, key: UUID, order: OrderCreate) -> Outcome:
        fingerprint = request_hash(order)

        # 1. A retry of an earlier request?
        earlier = await self.repo.find_by_key(user.sub, key)
        if earlier is not None:
            return self._replay(earlier, fingerprint)

        # 2. Current prices, from products.
        lines = await self._lines(order)
        total = sum(ln.line_total_cents for ln in lines)

        # 3. Save as pending. If a simultaneous retry won the race, answer like a retry.
        order_id = uuid4()
        if not await self.repo.create_pending(
            order_id=order_id, user_sub=user.sub, key=key, request_hash=fingerprint, lines=lines, total_cents=total
        ):
            raced = await self.repo.find_by_key(user.sub, key)
            assert raced is not None  # the row that won the race
            return self._replay(raced, fingerprint)

        # 4. Charge and record the result.
        await self._charge(order_id, total, user.sub)
        stored = await self.repo.find_by_key(user.sub, key)
        assert stored is not None
        self.metrics.orders.labels(status=stored.status).inc()
        self.log.info("order placed", order_id=str(order_id), status=stored.status, total_cents=total, lines=len(lines))
        return _outcome(stored, replayed=False)

    def _replay(self, earlier: StoredOrder, fingerprint: str) -> Outcome:
        if earlier.request_hash != fingerprint:
            return Outcome(409, error=("IDEMPOTENCY_CONFLICT", "this Idempotency-Key was already used with a different body"))
        if earlier.status == "pending":
            return Outcome(409, error=("IDEMPOTENCY_CONFLICT", "an order with this Idempotency-Key is still being placed; retry shortly"))
        self.log.info("idempotent replay", order_id=str(earlier.id), status=earlier.status)
        return _outcome(earlier, replayed=True)

    async def _lines(self, order: OrderCreate) -> list[Line]:
        ids = sorted({item.productId for item in order.items})
        results = await asyncio.gather(*(self.products.get(pid) for pid in ids), return_exceptions=True)
        found: dict[str, Any] = {}
        for pid, result in zip(ids, results, strict=True):
            if isinstance(result, DependencyTimeout):
                self.log.warn("products too slow", reason=str(result))
                raise ApiError(504, "PRODUCTS_TIMEOUT", "the product catalog did not answer in time; nothing was charged")
            if isinstance(result, DependencyError):
                self.log.warn("products failed", reason=str(result))
                raise ApiError(502, "PRODUCTS_ERROR", "the product catalog failed; nothing was charged")
            if isinstance(result, BaseException):
                raise result  # a bug, not a dependency problem: let it become a 500
            found[pid] = result
        unknown = [pid for pid, p in found.items() if p is None]
        if unknown:
            raise ApiError(422, "UNKNOWN_PRODUCT", f"unknown product(s): {', '.join(unknown)}")
        return [
            Line(product_id=item.productId, name=found[item.productId].name, quantity=item.quantity,
                 unit_price_cents=found[item.productId].price_cents)
            for item in order.items
        ]

    async def _charge(self, order_id: UUID, total: int, customer: str) -> None:
        try:
            charge = await self.payments.charge(order_id=order_id, amount_cents=total, customer_id=customer)
        except DependencyTimeout as err:
            # NB: payments may still have charged after we gave up. A real shop
            # would reconcile with the payment provider later; our mock is
            # deterministic per order, so a later check would give the same answer.
            self.log.warn("payments too slow", order_id=str(order_id), reason=str(err))
            await self.repo.finish(order_id, status="payment_error", error_code="PAYMENT_TIMEOUT")
            return
        except DependencyError as err:
            self.log.warn("payments failed", order_id=str(order_id), reason=str(err))
            await self.repo.finish(order_id, status="payment_error", error_code="PAYMENT_ERROR")
            return
        if charge.status == "approved":
            await self.repo.finish(order_id, status="paid", charge_id=charge.charge_id)
        else:
            await self.repo.finish(
                order_id, status="payment_declined", error_code="PAYMENT_DECLINED",
                decline_reason=charge.decline_reason, charge_id=charge.charge_id,
            )


def _outcome(order: StoredOrder, *, replayed: bool) -> Outcome:
    """The answer for a finished order. Replays get exactly the same answer."""
    oid = str(order.id)
    if order.status == "paid":
        return Outcome(201, order=to_api(order), replayed=replayed)
    if order.status == "payment_declined":
        reason = order.decline_reason or "declined"
        return Outcome(402, error=("PAYMENT_DECLINED", f"payment declined ({reason}); order {oid} was saved as payment_declined"), replayed=replayed)
    if order.error_code == "PAYMENT_TIMEOUT":
        return Outcome(504, error=("PAYMENT_TIMEOUT", f"the payment service did not answer in time; order {oid} was saved as payment_error"), replayed=replayed)
    return Outcome(502, error=("PAYMENT_ERROR", f"the payment service failed; order {oid} was saved as payment_error"), replayed=replayed)
