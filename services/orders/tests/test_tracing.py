"""Tracing: spans captured in memory and inspected, plus a real export."""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import SpanKind, StatusCode

from app.tracing import create_tracer_provider, traces_url
from conftest import bearer, order_headers

TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
PARENT = "00f067aa0ba902b7"
TRACEPARENT = f"00-{TRACE_ID}-{PARENT}-01"
ORDER = json.dumps({"items": [{"productId": "kb-01", "quantity": 1}]})


@pytest.fixture
def traced(make_app):
    exporter = InMemorySpanExporter()
    provider = create_tracer_provider({}, [SimpleSpanProcessor(exporter)])
    harness = make_app(tracer=provider.get_tracer("orders"))
    yield harness, exporter
    provider.shutdown()


def by_name(spans, name):
    return [s for s in spans if s.name == name]


def hex_trace(span):
    return format(span.context.trace_id, "032x")


class TestServerSpans:
    def test_continues_the_callers_trace(self, traced, tokens):
        h, exporter = traced
        h.client.post("/api/orders", content=ORDER, headers={**order_headers(tokens.sign()), "traceparent": TRACEPARENT, "x-request-id": "oggy-t1"})
        [server] = by_name(exporter.get_finished_spans(), "POST /api/orders")
        assert server.kind == SpanKind.SERVER
        assert hex_trace(server) == TRACE_ID
        assert format(server.parent.span_id, "016x") == PARENT
        assert server.attributes["request_id"] == "oggy-t1"
        assert server.attributes["http.route"] == "POST /api/orders"
        assert server.attributes["http.response.status_code"] == 201

    def test_new_trace_without_traceparent(self, traced, tokens):
        h, exporter = traced
        h.client.get("/api/orders", headers=bearer(tokens.sign()))
        [server] = by_name(exporter.get_finished_spans(), "GET /api/orders")
        assert server.parent is None
        assert server.context.trace_id != 0

    def test_5xx_is_an_error(self, traced, tokens):
        h, exporter = traced
        h.services.payments_mode = "error"
        h.client.post("/api/orders", content=ORDER, headers=order_headers(tokens.sign()))  # 502
        [server] = by_name(exporter.get_finished_spans(), "POST /api/orders")
        assert server.status.status_code == StatusCode.ERROR

    def test_probes_are_not_traced(self, traced):
        h, exporter = traced
        for url in ("/healthz", "/readyz", "/metrics"):
            h.client.get(url)
        assert exporter.get_finished_spans() == ()

    def test_log_lines_carry_the_trace_id(self, traced, tokens):
        h, exporter = traced
        h.client.post("/api/orders", content=ORDER, headers={**order_headers(tokens.sign()), "traceparent": TRACEPARENT})
        for msg in ("order placed", "request"):
            [line] = h.log_lines(msg)
            assert line["trace_id"] == TRACE_ID, msg
            assert len(line["span_id"]) == 16


class TestOneTraceAcrossServices:
    def test_calls_to_products_and_payments_are_child_spans(self, traced, tokens):
        h, exporter = traced
        h.client.post("/api/orders", content=ORDER, headers={**order_headers(tokens.sign()), "traceparent": TRACEPARENT})
        spans = exporter.get_finished_spans()
        [server] = by_name(spans, "POST /api/orders")
        # (Database spans need the real repo: see test_db.py.)
        for name in ("GET products", "POST payments /internal/charge"):
            found = by_name(spans, name)
            assert found, f"{name} span exists"
            assert all(s.kind == SpanKind.CLIENT and hex_trace(s) == TRACE_ID for s in found), name
        [charge] = by_name(spans, "POST payments /internal/charge")
        assert charge.parent.span_id == server.context.span_id
        assert charge.attributes["payment.status"] == "approved"

    def test_traceparent_is_sent_on_so_the_next_service_joins_the_trace(self, traced, tokens):
        h, exporter = traced
        h.client.post("/api/orders", content=ORDER, headers={**order_headers(tokens.sign()), "traceparent": TRACEPARENT})
        spans = exporter.get_finished_spans()
        [charge_span] = by_name(spans, "POST payments /internal/charge")
        [charge_call] = h.services.calls_to("/internal/charge")
        version, trace_id, parent_id, _flags = charge_call.headers["traceparent"].split("-")
        assert trace_id == TRACE_ID, "payments gets the same trace ID"
        assert parent_id == format(charge_span.context.span_id, "016x"), "payments' span will hang under our client span"
        [product_call] = h.services.calls_to("/api/products/")
        assert product_call.headers["traceparent"].split("-")[1] == TRACE_ID

    def test_a_payment_timeout_is_an_error_span(self, traced, tokens):
        h, exporter = traced
        h.services.payments_mode = "timeout"
        h.client.post("/api/orders", content=ORDER, headers=order_headers(tokens.sign()))
        [charge] = by_name(exporter.get_finished_spans(), "POST payments /internal/charge")
        assert charge.status.status_code == StatusCode.ERROR
        assert any(e.name == "exception" for e in charge.events)


class TestExport:
    def test_spans_really_reach_the_collector(self):
        received = []

        class Collector(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["content-length"]))
                received.append((self.path, self.headers["content-type"]))
                self.send_response(200)
                self.end_headers()

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Collector)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            provider = create_tracer_provider({"OTEL_EXPORTER_OTLP_ENDPOINT": f"http://127.0.0.1:{server.server_port}"})
            provider.get_tracer("orders").start_span("test span").end()
            provider.shutdown()  # flushes the batch
        finally:
            server.shutdown()
            server.server_close()
        assert received == [("/v1/traces", "application/x-protobuf")]

    def test_traces_url(self):
        assert traces_url({}) is None
        assert traces_url({"OTEL_EXPORTER_OTLP_ENDPOINT": "http://otel:4318/"}) == "http://otel:4318/v1/traces"
        assert traces_url({"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "http://x/t"}) == "http://x/t"
