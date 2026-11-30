"""Prometheus metrics, served at GET /metrics.

Same names and labels as products and payments, so one Grafana dashboard works
for every service: http_requests_total{route,code} and
http_request_duration_seconds{route}. Plus orders_created_total{status}.
"""

from __future__ import annotations

from dataclasses import dataclass

from prometheus_client import CollectorRegistry, Counter, Histogram, GCCollector, PlatformCollector, ProcessCollector


@dataclass(frozen=True)
class Metrics:
    registry: CollectorRegistry
    requests: Counter
    duration: Histogram
    orders: Counter


def create_metrics() -> Metrics:
    # A registry per app (not the global one), so tests don't share counters.
    registry = CollectorRegistry()
    ProcessCollector(registry=registry)  # CPU, memory, open files
    PlatformCollector(registry=registry)
    GCCollector(registry=registry)
    return Metrics(
        registry=registry,
        requests=Counter("http_requests", "HTTP requests by route and status code.", ["route", "code"], registry=registry),
        duration=Histogram(
            "http_request_duration_seconds",
            "HTTP request latency by route.",
            ["route"],
            buckets=(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30),
            registry=registry,
        ),
        orders=Counter("orders_created", "Orders placed, by final status.", ["status"], registry=registry),
    )
