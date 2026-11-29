// Public product routes (contract: api/openapi.yaml, tag "products").
// The /api prefix is kept: the ALB forwards /api/products* here unchanged.

import { sendError } from '../errors.js';

const PRODUCT_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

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

export function productRoutes(app, { repo }) {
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
    async (req) => ({ items: await repo.list({ q: req.query.q }) }),
  );

  app.get(
    '/api/products/:id',
    { schema: { response: { 200: product } } },
    async (req, reply) => {
      const { id } = req.params;
      // An ID that can't exist is simply "not found" (the contract lists only
      // 404 here), and it never reaches the database.
      const found = id.length >= 2 && id.length <= 32 && PRODUCT_ID.test(id) ? await repo.get(id) : null;
      if (!found) return sendError(reply, 404, 'NOT_FOUND', 'product not found');
      return found;
    },
  );
}
