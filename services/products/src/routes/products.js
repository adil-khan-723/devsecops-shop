// Product routes (contract: api/openapi.yaml, tags "products" and "partner").
// The /api prefix is kept: the ALB forwards /api/products* and /api/partner/*
// here unchanged.
//   GET  /api/products, /api/products/{id}   public
//   POST /api/products                       admin (group "admin")
//   GET  /api/partner/catalog                partner systems (scope "shop/partner.read")

import { requireAuth } from '../auth.js';
import { KEYS } from '../cache.js';
import { sendError } from '../errors.js';
import { UNIQUE_VIOLATION } from '../products-repo.js';
import { inRequestSpan } from '../tracing.js';

// The contract's ProductCreate. additionalProperties: false + our Ajv settings
// = unknown fields are rejected, so a client can't sneak in e.g. "currency".
const productCreate = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'name', 'priceCents'],
  properties: {
    id: { type: 'string', pattern: '^[a-z0-9]+(-[a-z0-9]+)*$', minLength: 2, maxLength: 32 },
    name: { type: 'string', minLength: 1, maxLength: 100 },
    description: { type: 'string', maxLength: 1000, default: '' },
    priceCents: { type: 'integer', minimum: 1, maximum: 100000000 },
  },
};

const partnerCatalog = {
  type: 'object',
  required: ['items', 'generatedAt'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'name', 'priceCents', 'currency'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          priceCents: { type: 'integer' },
          currency: { type: 'string' },
        },
      },
    },
    generatedAt: { type: 'string' },
  },
};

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

export function productRoutes(app, { repo, cache, verify }) {
  const allProducts = (reply) => cached(cache, reply, KEYS.list, async () => ({ items: await repo.list() }));

  app.post(
    '/api/products',
    {
      // onRequest = before the body is even read. (A preHandler would run
      // AFTER body validation, so strangers without a token would get
      // detailed validation errors: free documentation for an attacker.)
      onRequest: requireAuth(verify, { group: 'admin' }),
      schema: { body: productCreate, response: { 201: product } },
    },
    inRequestSpan(async (req, reply) => {
      let created;
      try {
        created = await repo.create(req.body);
      } catch (err) {
        if (err.code === UNIQUE_VIOLATION) {
          return sendError(reply, 409, 'PRODUCT_EXISTS', 'a product with this id already exists');
        }
        throw err;
      }
      // Writes clear the cache, so the new product shows up at once instead of
      // after the 60 s TTL. (A read that started just before the INSERT could
      // still re-cache the old list; the TTL limits that to 60 s at most.)
      await cache.del(KEYS.list, KEYS.item(created.id));
      // An audit line: who changed the catalog, and what.
      req.log.info({ product_id: created.id, price_cents: created.priceCents }, 'product created');
      reply.code(201).header('location', `/api/products/${created.id}`);
      return created;
    }),
  );

  app.get(
    '/api/partner/catalog',
    {
      // The gateway also requires an API key here, but that only picks the
      // partner's usage plan (rate limit, quota). The token is what proves who
      // the partner is, so that's what the service checks.
      onRequest: requireAuth(verify, { scope: 'shop/partner.read' }),
      schema: { response: { 200: partnerCatalog } },
    },
    inRequestSpan(async (req, reply) => {
      const { items } = await allProducts(reply);
      // Same data as the public list; the response schema drops "description".
      return { items, generatedAt: new Date().toISOString() };
    }),
  );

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
    inRequestSpan(async (req, reply) => {
      const { q } = req.query;
      if (q) {
        // Searches aren't cached: too many possible keys for too little gain.
        reply.header('x-cache', 'BYPASS');
        return { items: await repo.list({ q }) };
      }
      return allProducts(reply);
    }),
  );

  app.get(
    '/api/products/:id',
    { schema: { response: { 200: product } } },
    inRequestSpan(async (req, reply) => {
      const { id } = req.params;
      // An ID that can't exist is simply "not found" (the contract lists only
      // 404 here), and it never reaches the database.
      const found = isProductId(id) ? await cached(cache, reply, KEYS.item(id), () => repo.get(id)) : null;
      if (!found) return sendError(reply, 404, 'NOT_FOUND', 'product not found'); // "not found" is never cached
      return found;
    }),
  );
}
