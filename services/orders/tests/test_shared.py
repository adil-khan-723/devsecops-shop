"""Behaviour shared with products and payments: request ID, health, metrics,
the Error shape, JSON access logs."""

from __future__ import annotations

import re
import time

import pytest

UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")


class TestHealth:
    def test_healthz_always_ok(self, make_app):
        h = make_app(ready=False)
        h.repo.down = True
        res = h.client.get("/healthz")
        assert res.status_code == 200
        assert res.json() == {"status": "ok"}

    def test_readyz_follows_the_flag_and_the_database(self, make_app):
        h = make_app(ready=False)
        assert h.client.get("/readyz").status_code == 503
        h.state.ready = True
        assert h.client.get("/readyz").json() == {"status": "ok"}
        h.repo.down = True
        res = h.client.get("/readyz")
        assert res.status_code == 503
        assert res.json() == {"status": "not_ready"}
        [warn] = h.log_lines("not ready: database check failed")
        assert warn["level"] == "warn"

    def test_readyz_does_not_hang_with_a_hung_database(self, make_app):
        import asyncio

        h = make_app()

        async def hang():
            await asyncio.sleep(60)

        h.repo.ping = hang  # type: ignore[method-assign]
        start = time.monotonic()
        assert h.client.get("/readyz").status_code == 503
        assert time.monotonic() - start < 3


class TestRequestId:
    def test_generated_when_missing(self, make_app):
        assert UUID.match(make_app().client.get("/healthz").headers["x-request-id"])

    def test_echoed_when_valid(self, make_app):
        res = make_app().client.get("/healthz", headers={"x-request-id": "oggy-req.1_A"})
        assert res.headers["x-request-id"] == "oggy-req.1_A"

    @pytest.mark.parametrize("bad", ["has space", "a" * 129, "<script>", ""])
    def test_replaced_when_invalid(self, make_app, bad):
        assert UUID.match(make_app().client.get("/healthz", headers={"x-request-id": bad}).headers["x-request-id"])

    def test_nosniff_everywhere(self, make_app):
        h = make_app()
        for url in ("/healthz", "/nope"):
            assert h.client.get(url).headers["x-content-type-options"] == "nosniff"


class TestErrors:
    def test_unknown_route_404_error_shape(self, make_app):
        res = make_app().client.get("/api/nope", headers={"x-request-id": "oggy-404"})
        assert res.status_code == 404
        assert res.json() == {"error": {"code": "NOT_FOUND", "message": "no such route", "requestId": "oggy-404"}}

    def test_wrong_method_405_error_shape(self, make_app):
        res = make_app().client.delete("/api/orders")
        assert res.status_code == 405
        assert res.json()["error"]["code"] == "METHOD_NOT_ALLOWED"

    def test_crash_500_details_only_in_log(self, make_app, tokens):
        from conftest import bearer

        h = make_app()

        async def boom(*args, **kwargs):
            raise RuntimeError("password=hunter2 in a SQL error")

        h.repo.list_for_user = boom  # type: ignore[method-assign]
        res = h.client.get("/api/orders", headers=bearer(tokens.sign()))
        assert res.status_code == 500
        assert res.json()["error"]["code"] == "INTERNAL"
        assert res.json()["error"]["message"] == "internal error"
        assert "hunter2" not in res.text
        [line] = h.log_lines("unhandled error")
        assert line["level"] == "error"
        assert "hunter2" in line["err"]["message"]
        assert line["request_id"] == res.headers["x-request-id"]
        assert line["user_id"] == "oggy-customer-sub"

    def test_no_api_docs_exposed(self, make_app):
        h = make_app()
        for url in ("/docs", "/redoc", "/openapi.json"):
            assert h.client.get(url).status_code == 404


class TestAccessLog:
    def test_one_line_per_request_with_shared_fields(self, make_app):
        h = make_app()
        res = h.client.get("/api/nope", headers={"x-request-id": "oggy-log"})
        [line] = h.log_lines("request")
        assert line["level"] == "info"
        assert line["service"] == "orders"
        assert line["request_id"] == "oggy-log"
        assert line["method"] == "GET"
        assert line["route"] == "unmatched"
        assert line["status"] == res.status_code
        assert isinstance(line["duration_ms"], int)
        assert line["ts"].endswith("Z")

    def test_route_is_the_pattern_not_the_raw_url(self, make_app, tokens):
        from conftest import bearer

        h = make_app()
        h.client.get("/api/orders/11111111-1111-4111-8111-111111111111", headers=bearer(tokens.sign()))
        [line] = h.log_lines("request")
        assert line["route"] == "GET /api/orders/{order_id}"
        assert line["user_id"] == "oggy-customer-sub"

    def test_probes_only_at_debug(self, make_app):
        h = make_app()
        h.client.get("/healthz")
        assert h.log_lines("request") == []
        h = make_app({"LOG_LEVEL": "debug"})
        h.client.get("/healthz")
        [line] = h.log_lines("request")
        assert line["level"] == "debug"


class TestMetrics:
    def test_counts_by_route_pattern_and_status(self, make_app, tokens):
        from conftest import bearer

        h = make_app()
        h.client.get("/healthz")
        h.client.get("/healthz")
        h.client.get("/some/random/path")
        h.client.get("/api/orders/11111111-1111-4111-8111-111111111111", headers=bearer(tokens.sign()))
        body = h.client.get("/metrics").text
        assert 'http_requests_total{code="200",route="GET /healthz"} 2.0' in body
        assert 'http_requests_total{code="404",route="unmatched"} 1.0' in body
        assert 'route="GET /api/orders/{order_id}"' in body
        assert "random" not in body
        assert "process_resident_memory_bytes" in body

    def test_orders_by_status(self, make_app, tokens):
        import json

        from conftest import order_headers

        h = make_app()
        h.client.post("/api/orders", content=json.dumps({"items": [{"productId": "kb-01", "quantity": 1}]}), headers=order_headers(tokens.sign()))
        assert 'orders_created_total{status="paid"} 1.0' in h.client.get("/metrics").text
