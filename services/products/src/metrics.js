// Prometheus metrics, served at GET /metrics.
//
// Same metric names and labels as payments, so one Grafana dashboard works for
// every service: http_requests_total{route,code} and
// http_request_duration_seconds{route}.

import client from 'prom-client';

export function createMetrics() {
  // A registry per app (not prom-client's global one), so tests don't share counters.
  const registry = new client.Registry();
  client.collectDefaultMetrics({ register: registry }); // CPU, memory, event loop lag, GC

  const requests = new client.Counter({
    name: 'http_requests_total',
    help: 'HTTP requests by route and status code.',
    labelNames: ['route', 'code'],
    registers: [registry],
  });

  const duration = new client.Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request latency by route.',
    labelNames: ['route'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [registry],
  });

  // Cache effectiveness: hit rate = hit / (hit + miss). "error" means Redis
  // was down or slow and the database answered instead.
  const cache = new client.Counter({
    name: 'products_cache_operations_total',
    help: 'Redis cache operations by type and result.',
    labelNames: ['op', 'result'],
    registers: [registry],
  });

  return { registry, requests, duration, cache };
}
