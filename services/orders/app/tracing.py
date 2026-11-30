"""Tracing (OpenTelemetry), the same design as products and payments.

A trace is one request's journey; each step is a span. orders is the middle of
the journey: its server span continues the caller's trace (`traceparent`), and
its calls to products and payments carry `traceparent` onward, so all three
services' spans land in ONE trace in Grafana. That's how the Phase 1 demo finds
the slow payments call from a single request ID.

There is always a real tracer, so every request gets a trace ID for its log
lines. Spans are only SENT when OTEL_EXPORTER_OTLP_ENDPOINT (or
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) is set, e.g. http://otel-lgtm:4318.
"""

from __future__ import annotations

from collections.abc import Iterator, Mapping, MutableMapping
from contextlib import contextmanager
from typing import Any

from opentelemetry import trace
from opentelemetry.context import Context
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import SpanProcessor, TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.trace import Span, SpanKind, Status, StatusCode, Tracer
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

# W3C Trace Context: the standard `traceparent` header every service speaks.
_propagator = TraceContextTextMapPropagator()


def traces_url(env: Mapping[str, str]) -> str | None:
    """The standard OTLP variables: a traces-specific URL, or the base endpoint + /v1/traces."""
    if env.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"):
        return env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"]
    if env.get("OTEL_EXPORTER_OTLP_ENDPOINT"):
        return env["OTEL_EXPORTER_OTLP_ENDPOINT"].rstrip("/") + "/v1/traces"
    return None


def create_tracer_provider(env: Mapping[str, str], extra_processors: list[SpanProcessor] | None = None) -> TracerProvider:
    """Shut it down on exit, so the last spans are flushed."""
    provider = TracerProvider(resource=Resource.create({"service.name": "orders"}))
    for processor in extra_processors or []:
        provider.add_span_processor(processor)
    if url := traces_url(env):
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter  # only when exporting

        # The URL is passed explicitly, so "whether" and "where" both come from
        # `env` (left alone, the exporter reads the process environment itself).
        provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=url)))  # batches, in the background
    return provider


def local_tracer() -> Tracer:
    """Real trace IDs, nothing exported (the default, and for tests)."""
    return TracerProvider().get_tracer("orders")


def extract(headers: Mapping[str, str]) -> Context:
    """The caller's trace context, from its `traceparent` header (if any)."""
    return _propagator.extract(headers)


def inject(headers: MutableMapping[str, str]) -> MutableMapping[str, str]:
    """Adds `traceparent` for the current span, so the next service joins this trace."""
    _propagator.inject(headers)
    return headers


@contextmanager
def child_span(tracer: Tracer, name: str, attributes: dict[str, Any]) -> Iterator[Span]:
    """A CLIENT span under the current one (a call to another service or the
    database). Errors are recorded on it and re-raised."""
    with tracer.start_as_current_span(name, kind=SpanKind.CLIENT, attributes=attributes, record_exception=True,
                                      set_status_on_exception=True) as span:
        yield span


def mark_error(span: Span, message: str) -> None:
    span.set_status(Status(StatusCode.ERROR, message))


def current_ids() -> tuple[str, str] | None:
    """(trace_id, span_id) of the current span, as the hex strings Grafana shows."""
    ctx = trace.get_current_span().get_span_context()
    if not ctx.is_valid:
        return None
    return format(ctx.trace_id, "032x"), format(ctx.span_id, "016x")
