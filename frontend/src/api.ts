// Calls to our API (same origin: /api/...). Every failure becomes an ApiError
// with the request ID, so the UI can show it: quoting that ID is how a
// support person finds the exact logs and trace (PROJECT_GOAL §5.15).

export interface Product {
  id: string;
  name: string;
  description: string;
  priceCents: number;
  currency: 'USD';
}

export interface OrderItem {
  productId: string;
  name: string;
  quantity: number;
  unitPriceCents: number;
  lineTotalCents: number;
}

export interface Order {
  id: string;
  status: 'paid' | 'payment_declined' | 'payment_error';
  items: OrderItem[];
  totalCents: number;
  currency: 'USD';
  createdAt: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number, // 0 = never reached the server
    readonly code: string,
    message: string,
    readonly requestId: string | null,
  ) {
    super(message);
  }
}

export interface Result<T> {
  data: T;
  requestId: string | null;
  /** POST /api/orders: true when the server returned the stored result of an earlier try. */
  replayed: boolean;
}

interface CallOptions {
  body?: unknown;
  token?: string | null;
  idempotencyKey?: string;
}

export function createApi(base: string, fetchFn: typeof fetch = (...a) => fetch(...a)) {
  async function call<T>(method: string, path: string, opts: CallOptions = {}): Promise<Result<T>> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.idempotencyKey) headers['idempotency-key'] = opts.idempotencyKey;

    let res: Response;
    try {
      res = await fetchFn(`${base}${path}`, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        credentials: 'same-origin',
      });
    } catch {
      throw new ApiError(0, 'NETWORK_ERROR', 'Could not reach the shop. Check your connection and try again.', null);
    }

    const requestId = res.headers.get('x-request-id');
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      // not JSON (e.g. a proxy's error page): handled below
    }
    if (!res.ok) {
      const err = (body as { error?: { code?: unknown; message?: unknown; requestId?: unknown } } | null)?.error;
      throw new ApiError(
        res.status,
        typeof err?.code === 'string' ? err.code : `HTTP_${res.status}`,
        typeof err?.message === 'string' ? err.message : `The shop answered with an error (HTTP ${res.status}).`,
        typeof err?.requestId === 'string' && err.requestId ? err.requestId : requestId,
      );
    }
    return { data: body as T, requestId, replayed: res.headers.get('idempotent-replayed') === 'true' };
  }

  return {
    listProducts: (q?: string) => call<{ items: Product[] }>('GET', `/products${q ? `?q=${encodeURIComponent(q)}` : ''}`),
    createProduct: (p: { id: string; name: string; description: string; priceCents: number }, token: string) =>
      call<Product>('POST', '/products', { body: p, token }),
    placeOrder: (items: { productId: string; quantity: number }[], token: string, idempotencyKey: string) =>
      call<Order>('POST', '/orders', { body: { items }, token, idempotencyKey }),
    listOrders: (token: string) => call<{ items: Order[] }>('GET', '/orders', { token }),
    getOrder: (id: string, token: string) => call<Order>('GET', `/orders/${encodeURIComponent(id)}`, { token }),
  };
}

export type Api = ReturnType<typeof createApi>;
