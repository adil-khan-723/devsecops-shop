// Platform routes (contract: api/internal.yaml). Not under /api, so the ALB and
// API Gateway never expose them; only Kubernetes, Docker and Prometheus call them.

export function healthRoutes(app, { state, metrics, pingDb, readinessTimeoutMs }) {
  // Liveness: "the process is running and can answer". It never checks
  // dependencies. If it did, a database outage would make Kubernetes restart
  // every pod, which fixes nothing and makes things worse.
  app.get('/healthz', async () => ({ status: 'ok' }));

  // Readiness: "send me traffic". Not ready while starting, while shutting
  // down, or while Postgres doesn't answer: Kubernetes then stops routing
  // requests here until it's back, instead of users getting errors.
  app.get('/readyz', async (req, reply) => {
    if (state.ready) {
      try {
        await withTimeout(pingDb(), readinessTimeoutMs);
        return { status: 'ok' };
      } catch (err) {
        req.log.warn({ err: { message: err.message, code: err.code } }, 'not ready: database check failed');
      }
    }
    reply.code(503);
    return { status: 'not_ready' };
  });

  app.get('/metrics', async (req, reply) => {
    reply.header('content-type', metrics.registry.contentType);
    return metrics.registry.metrics();
  });
}

// A probe must answer quickly (Kubernetes' default timeout is 1 s). If the
// database hangs, say "not ready" now rather than hang with it.
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
