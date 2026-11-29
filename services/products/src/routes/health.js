// Platform routes (contract: api/internal.yaml). Not under /api, so the ALB and
// API Gateway never expose them; only Kubernetes, Docker and Prometheus call them.

export function healthRoutes(app, { state, metrics }) {
  // Liveness: "the process is running and can answer". It never checks
  // dependencies. If it did, a database outage would make Kubernetes restart
  // every pod, which fixes nothing and makes things worse.
  app.get('/healthz', async () => ({ status: 'ok' }));

  // Readiness: "send me traffic". Not ready while starting and while shutting
  // down. (Step 2 adds: not ready while Postgres is unreachable.)
  app.get('/readyz', async (req, reply) => {
    if (!state.ready) {
      reply.code(503);
      return { status: 'not_ready' };
    }
    return { status: 'ok' };
  });

  app.get('/metrics', async (req, reply) => {
    reply.header('content-type', metrics.registry.contentType);
    return metrics.registry.metrics();
  });
}
