// Public product routes (contract: api/openapi.yaml, tag "products").
// The /api prefix is kept: the ALB forwards /api/products* here unchanged.

import { KEYS } from '../cache.js';
import { sendError } from '../errors.js';

const PRODUCT_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const isProductId = (id) => typeof id === 'string' && id.length >= 2 && id.length <= 32 && PRODUCT_ID.test(id);

// Response schemas do two jobs: faster JSON output, and only these fields can
// ever be sent. A column added to the table later (say, a supplier's cost
// price) can't leak through by accident.
const product = {
  type: 'object',
  required: ['id', 'name', 'description', 'priceCents', 'currency'],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    description: { type: 'string' },
    priceCents: { type: 'integer' },
    currency: { type: 'string' },
  },
};

// Cache-aside ("lazy loading"): look in the cache; on a miss read Postgres and
// put the answer in the cache for next time. X-Cache shows which one answered.
async function cached(cache, reply, key, load) {
  const hit = await cache.get(key);
  if (hit !== undefined) {
    reply.header('x-cache', 'HIT');
    return hit;
  }
  const value = await load();
  reply.header('x-cache', cache.enabled ? 'MISS' : 'BYPASS');
  // Not awaited: the caller shouldn't wait for the cache write.
  if (value !== null) void cache.set(key, value);
  return value;
}

export function productRoutes(app, { repo, cache }) {
  app.get(
    '/api/products',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: { q: { type: 'string', maxLength: 64 } },
        },
        response: {
          200: { type: 'object', required: ['items'], properties: { items: { type: 'array', items: product } } },
        },
      },
    },
    async (req, reply) => {
      const { q } = req.query;
      if (q) {
        // Searches aren't cached: too many possible keys for too little gain.
        reply.header('x-cache', 'BYPASS');
        return { items: await repo.list({ q }) };
      }
      return cached(cache, reply, KEYS.list, async () => ({ items: await repo.list() }));
    },
  );

  app.get(
    '/api/products/:id',
    { schema: { response: { 200: product } } },
    async (req, reply) => {
      const { id } = req.params;
      // An ID that can't exist is simply "not found" (the contract lists only
      // 404 here), and it never reaches the database.
      const found = isProductId(id) ? await cached(cache, reply, KEYS.item(id), () => repo.get(id)) : null;
      if (!found) return sendError(reply, 404, 'NOT_FOUND', 'product not found'); // "not found" is never cached
      return found;
    },
  );
}
