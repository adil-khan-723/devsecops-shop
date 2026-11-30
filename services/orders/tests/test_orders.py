"""Placing, listing and reading orders (fake repo, fake products and payments)."""

from __future__ import annotations

import json
import uuid

import pytest

from conftest import bearer, order_headers, stored

ORDER = {"items": [{"productId": "kb-01", "quantity": 1}, {"productId": "ms-02", "quantity": 2}]}


def place(h, token, body=ORDER, key=None):
    return h.client.post("/api/orders", content=json.dumps(body), headers=order_headers(token, key))


class TestPlaceOrder:
    def test_paid_order_201_in_the_contract_shape(self, make_app, tokens):
        h = make_app()
        res = place(h, tokens.sign())
        assert res.status_code == 201
        body = res.json()
        assert body["status"] == "paid"
        assert body["items"] == [
            {"productId": "kb-01", "name": "Mechanical Keyboard", "quantity": 1, "unitPriceCents": 8999, "lineTotalCents": 8999},
            {"productId": "ms-02", "name": "Travel Mouse", "quantity": 2, "unitPriceCents": 1999, "lineTotalCents": 3998},
        ]
        assert body["totalCents"] == 12997
        assert body["currency"] == "USD"
        assert body["createdAt"].endswith("Z")
        uuid.UUID(body["id"])
        assert res.headers["location"] == f"/api/orders/{body['id']}"
        assert res.headers["idempotent-replayed"] == "false"

    def test_prices_come_from_products_never_from_the_client(self, make_app, tokens):
        h = make_app()
        cheat = {"items": [{"productId": "kb-01", "quantity": 1, "unitPriceCents": 1}]}
        assert place(h, tokens.sign(), cheat).status_code == 400  # unknown field: rejected outright
        assert h.services.calls == []

    def test_calls_products_once_per_product_and_payments_once(self, make_app, tokens):
        h = make_app()
        place(h, tokens.sign(), {"items": [{"productId": "kb-01", "quantity": 1}, {"productId": "kb-01", "quantity": 3}]})
        assert len(h.services.calls_to("/api/products/")) == 1
        [charge] = h.services.calls_to("/internal/charge")
        sent = json.loads(charge.content)
        assert sent["amountCents"] == 4 * 8999
        assert sent["currency"] == "USD"
        assert sent["customerId"] == "oggy-customer-sub"

    def test_passes_the_request_id_on_but_not_the_users_token(self, make_app, tokens):
        h = make_app()
        headers = {**order_headers(tokens.sign()), "x-request-id": "oggy-trace-1"}
        h.client.post("/api/orders", content=json.dumps(ORDER), headers=headers)
        for call in h.services.calls:
            assert call.headers["x-request-id"] == "oggy-trace-1"
            assert "authorization" not in call.headers  # least privilege: neither service needs it

    def test_logs_the_order_with_the_user(self, make_app, tokens):
        h = make_app()
        place(h, tokens.sign())
        [line] = h.log_lines("order placed")
        assert line["user_id"] == "oggy-customer-sub"
        assert line["status"] == "paid"
        assert line["total_cents"] == 12997


class TestIdempotency:
    def test_same_key_same_body_replays_without_charging_again(self, make_app, tokens):
        h = make_app()
        token, key = tokens.sign(), str(uuid.uuid4())
        first = place(h, token, key=key)
        again = place(h, token, key=key)
        assert again.status_code == 201
        assert again.json() == first.json()
        assert again.headers["idempotent-replayed"] == "true"
        assert len(h.services.calls_to("/internal/charge")) == 1, "charged exactly once"
        assert len(h.repo.rows) == 1

    def test_same_body_with_different_json_formatting_is_still_the_same_request(self, make_app, tokens):
        h = make_app()
        token, key = tokens.sign(), str(uuid.uuid4())
        place(h, token, key=key)
        reformatted = '{ "items" : [ {"quantity":1,"productId":"kb-01"}, {"quantity":2,"productId":"ms-02"} ] }'
        res = h.client.post("/api/orders", content=reformatted, headers=order_headers(token, key))
        assert res.status_code == 201
        assert res.headers["idempotent-replayed"] == "true"

    def test_same_key_different_body_409(self, make_app, tokens):
        h = make_app()
        token, key = tokens.sign(), str(uuid.uuid4())
        place(h, token, key=key)
        res = place(h, token, {"items": [{"productId": "kb-01", "quantity": 5}]}, key=key)
        assert res.status_code == 409
        assert res.json()["error"]["code"] == "IDEMPOTENCY_CONFLICT"

    def test_keys_are_per_customer(self, make_app, tokens):
        h = make_app()
        key = str(uuid.uuid4())
        place(h, tokens.sign(sub="oggy-customer-sub"), key=key)
        other = place(h, tokens.sign(sub="someone-else"), key=key)
        assert other.status_code == 201
        assert other.headers["idempotent-replayed"] == "false", "another customer's key is just a new order"
        assert len(h.repo.rows) == 2

    def test_a_declined_order_replays_as_declined(self, make_app, tokens):
        h = make_app()
        h.services.payments_mode = "decline"
        token, key = tokens.sign(), str(uuid.uuid4())
        assert place(h, token, key=key).status_code == 402
        h.services.payments_mode = "approve"  # even if payment would work now
        again = place(h, token, key=key)
        assert again.status_code == 402
        assert again.headers["idempotent-replayed"] == "true"

    @pytest.mark.parametrize("key", [None, "", "not-a-uuid", "1234"])
    def test_key_missing_or_not_a_uuid_400(self, make_app, tokens, key):
        h = make_app()
        headers = {**bearer(tokens.sign()), "content-type": "application/json"}
        if key is not None:
            headers["idempotency-key"] = key
        res = h.client.post("/api/orders", content=json.dumps(ORDER), headers=headers)
        assert res.status_code == 400
        assert "Idempotency-Key" in res.json()["error"]["message"]


class TestPaymentOutcomes:
    @pytest.mark.parametrize(
        ("mode", "status", "code", "saved_as"),
        [
            ("decline", 402, "PAYMENT_DECLINED", "payment_declined"),
            ("timeout", 504, "PAYMENT_TIMEOUT", "payment_error"),
            ("error", 502, "PAYMENT_ERROR", "payment_error"),
        ],
    )
    def test_failed_payment_keeps_the_order(self, make_app, tokens, mode, status, code, saved_as):
        h = make_app()
        h.services.payments_mode = mode
        res = place(h, tokens.sign())
        assert res.status_code == status
        err = res.json()["error"]
        assert err["code"] == code
        assert saved_as in err["message"]
        assert err["requestId"] == res.headers["x-request-id"]
        [row] = h.repo.rows
        assert row.order.status == saved_as
        assert str(row.order.id) in err["message"], "the message names the saved order"

    def test_declined_names_the_reason(self, make_app, tokens):
        h = make_app()
        h.services.payments_mode = "decline"
        assert "insufficient_funds" in place(h, tokens.sign()).json()["error"]["message"]


class TestProductProblems:
    def test_unknown_product_422_and_nothing_saved_or_charged(self, make_app, tokens):
        h = make_app()
        res = place(h, tokens.sign(), {"items": [{"productId": "zz-99", "quantity": 1}, {"productId": "kb-01", "quantity": 1}]})
        assert res.status_code == 422
        assert res.json()["error"]["code"] == "UNKNOWN_PRODUCT"
        assert "zz-99" in res.json()["error"]["message"]
        assert h.repo.rows == []
        assert h.services.calls_to("/internal/charge") == []

    @pytest.mark.parametrize(("mode", "status", "code"), [("timeout", 504, "PRODUCTS_TIMEOUT"), ("error", 502, "PRODUCTS_ERROR")])
    def test_products_down_nothing_saved_or_charged(self, make_app, tokens, mode, status, code):
        h = make_app()
        h.services.products_mode = mode
        res = place(h, tokens.sign())
        assert res.status_code == status
        assert res.json()["error"]["code"] == code
        assert h.repo.rows == []
        assert h.services.calls_to("/internal/charge") == []

    def test_nonsense_from_products_is_not_trusted(self, make_app, tokens):
        h = make_app()
        h.services.catalog["kb-01"] = {**h.services.catalog["kb-01"], "priceCents": -5}
        assert place(h, tokens.sign(), {"items": [{"productId": "kb-01", "quantity": 1}]}).status_code == 502


class TestRequestValidation:
    @pytest.mark.parametrize(
        "body",
        [
            {},
            {"items": []},
            {"items": [{"productId": "kb-01"}]},
            {"items": [{"productId": "kb-01", "quantity": 0}]},
            {"items": [{"productId": "kb-01", "quantity": 100}]},
            {"items": [{"productId": "kb-01", "quantity": "2"}]},  # strict: no "2" -> 2
            {"items": [{"productId": "kb-01", "quantity": 1.0}]},
            {"items": [{"productId": "KB_01", "quantity": 1}]},
            {"items": [{"productId": "kb-01", "quantity": 1}], "status": "paid"},
            {"items": [{"productId": "kb-01", "quantity": 1}] * 21},
        ],
    )
    def test_invalid_body_400_nothing_called(self, make_app, tokens, body):
        h = make_app()
        res = place(h, tokens.sign(), body)
        assert res.status_code == 400
        assert res.json()["error"]["code"] == "VALIDATION_FAILED"
        assert h.services.calls == []

    def test_message_names_the_field(self, make_app, tokens):
        res = place(make_app(), tokens.sign(), {"items": [{"productId": "kb-01", "quantity": 100}]})
        assert res.json()["error"]["message"].startswith("items.0.quantity:")

    def test_broken_json_400(self, make_app, tokens):
        h = make_app()
        res = h.client.post("/api/orders", content='{"items": [', headers=order_headers(tokens.sign()))
        assert res.status_code == 400

    def test_not_json_415(self, make_app, tokens):
        h = make_app()
        headers = {**order_headers(tokens.sign()), "content-type": "text/plain"}
        assert h.client.post("/api/orders", content=json.dumps(ORDER), headers=headers).status_code == 415

    def test_body_over_64_kib_413(self, make_app, tokens):
        h = make_app()
        res = h.client.post("/api/orders", content="x" * (65 * 1024), headers=order_headers(tokens.sign()))
        assert res.status_code == 413
        assert res.json()["error"]["code"] == "PAYLOAD_TOO_LARGE"

    def test_token_checked_before_the_body(self, make_app):
        h = make_app()
        res = h.client.post("/api/orders", content="{ broken", headers={"content-type": "application/json"})
        assert res.status_code == 401


class TestReadingOrders:
    def test_lists_only_my_orders_newest_first(self, make_app, tokens):
        h = make_app()
        mine_old, mine_new, theirs = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
        from conftest import _Row

        h.repo.rows += [
            _Row(stored(mine_old, minutes_ago=10), "oggy-customer-sub", uuid.uuid4()),
            _Row(stored(mine_new, minutes_ago=1), "oggy-customer-sub", uuid.uuid4()),
            _Row(stored(theirs), "someone-else", uuid.uuid4()),
            _Row(stored(uuid.uuid4(), status="pending"), "oggy-customer-sub", uuid.uuid4()),
        ]
        res = h.client.get("/api/orders", headers=bearer(tokens.sign()))
        assert res.status_code == 200
        assert [o["id"] for o in res.json()["items"]] == [str(mine_new), str(mine_old)]

    def test_limit(self, make_app, tokens):
        h = make_app()
        from conftest import _Row

        h.repo.rows += [_Row(stored(uuid.uuid4(), minutes_ago=i), "oggy-customer-sub", uuid.uuid4()) for i in range(5)]
        assert len(h.client.get("/api/orders?limit=2", headers=bearer(tokens.sign())).json()["items"]) == 2
        for bad in ("0", "101", "x"):
            assert h.client.get(f"/api/orders?limit={bad}", headers=bearer(tokens.sign())).status_code == 400

    def test_get_my_order(self, make_app, tokens):
        h = make_app()
        res = place(h, tokens.sign())
        got = h.client.get(f"/api/orders/{res.json()['id']}", headers=bearer(tokens.sign()))
        assert got.status_code == 200
        assert got.json() == res.json()

    def test_someone_elses_order_is_404_not_403(self, make_app, tokens):
        h = make_app()
        order_id = place(h, tokens.sign()).json()["id"]
        res = h.client.get(f"/api/orders/{order_id}", headers=bearer(tokens.sign(sub="someone-else")))
        assert res.status_code == 404
        assert res.json()["error"]["code"] == "NOT_FOUND"
        missing = h.client.get(f"/api/orders/{uuid.uuid4()}", headers=bearer(tokens.sign(sub="someone-else")))
        assert res.json()["error"]["message"] == missing.json()["error"]["message"], "indistinguishable from a missing order"

    @pytest.mark.parametrize("bad", ["not-a-uuid", "1", "' OR 1=1 --"])
    def test_not_a_uuid_is_404(self, make_app, tokens, bad):
        assert make_app().client.get(f"/api/orders/{bad}", headers=bearer(tokens.sign())).status_code == 404

    def test_reads_need_orders_read_scope(self, make_app, tokens):
        h = make_app()
        res = h.client.get("/api/orders", headers=bearer(tokens.sign(scope="openid shop/orders.write")))
        assert res.status_code == 403
