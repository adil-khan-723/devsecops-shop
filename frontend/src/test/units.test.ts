import { describe, expect, it, vi } from 'vitest';
import { ApiError, createApi } from '../api';
import { decodeClaims, safeReturnTo, sessionFrom } from '../auth';
import { cartFingerprint, checkoutKey, createCart, forgetCheckoutKey, MAX_LINES } from '../cart';
import { ConfigError, parseConfig } from '../config';
import { formatCents, parseDollars } from '../money';
import type { User } from 'oidc-client-ts';

const good = { apiBase: '/api', oidc: { authority: 'https://idp.test/pool', clientId: 'frontend-client', scope: 'openid email' } };

describe('config', () => {
  it('accepts a valid config', () => {
    expect(parseConfig(good)).toEqual(good);
    expect(parseConfig({ ...good, apiBase: '/api/' }).apiBase).toBe('/api');
  });
  it.each([
    ['apiBase on another site', { ...good, apiBase: 'https://evil.test/api' }, /path on this site/],
    ['protocol-relative apiBase', { ...good, apiBase: '//evil.test/api' }, /path on this site/],
    ['authority not http(s)', { ...good, oidc: { ...good.oidc, authority: 'javascript:alert(1)' } }, /http\(s\) URL/],
    ['no openid scope', { ...good, oidc: { ...good.oidc, scope: 'email' } }, /must include "openid"/],
    ['missing clientId', { ...good, oidc: { ...good.oidc, clientId: '' } }, /clientId must be a non-empty string/],
    ['not an object', [], /must be an object/],
  ])('rejects %s', (_name, raw, message) => {
    expect(() => parseConfig(raw)).toThrow(ConfigError);
    expect(() => parseConfig(raw)).toThrow(message);
  });
});

describe('money', () => {
  it('formats cents', () => {
    expect(formatCents(129900)).toBe('$1,299.00');
    expect(formatCents(5)).toBe('$0.05');
  });
  it.each([
    ['12.34', 1234],
    ['12', 1200],
    ['12.3', 1230],
    [' 0.99 ', 99],
    ['0.1', 10],
  ])('parses %s exactly (no floating point)', (input, cents) => expect(parseDollars(input)).toBe(cents));
  it.each(['', 'abc', '12.345', '-5', '1e3', '0', '0.00', '1000000.01'])('rejects %j', (input) => expect(parseDollars(input)).toBeNull());
});

describe('auth helpers', () => {
  const token = (claims: object) => `x.${btoa(JSON.stringify(claims)).replace(/=+$/, '')}.y`;
  const user = (claims: object, expired = false) =>
    ({ access_token: token(claims), expired, profile: { sub: 'oggy-sub', email: 'oggy@example.test' } }) as unknown as User;

  it('reads groups from the access token (UI only)', () => {
    expect(decodeClaims(token({ 'cognito:groups': ['admin'] }))).toEqual({ 'cognito:groups': ['admin'] });
    expect(sessionFrom(user({ 'cognito:groups': ['admin'] }))?.isAdmin).toBe(true);
    expect(sessionFrom(user({ 'cognito:groups': ['customer'] }))?.isAdmin).toBe(false);
    expect(sessionFrom(user({}))?.groups).toEqual([]);
  });
  it('an expired login is no session', () => {
    expect(sessionFrom(user({}, true))).toBeNull();
    expect(sessionFrom(null)).toBeNull();
  });
  it('garbage tokens decode to nothing instead of crashing', () => {
    expect(decodeClaims('not-a-jwt')).toEqual({});
    expect(decodeClaims('a.!!!.b')).toEqual({});
  });
  it.each([
    ['/cart', '/cart'],
    ['/orders/42', '/orders/42'],
    ['//evil.test', '/'],
    ['https://evil.test', '/'],
    ['javascript:alert(1)', '/'],
    [undefined, '/'],
  ])('after login, only go back to a path on this site: %s -> %s', (input, expected) => expect(safeReturnTo(input)).toBe(expected));
});

describe('cart', () => {
  const kb = { id: 'kb-01', name: 'Keyboard', priceCents: 8999 };
  it('adds, merges, totals and persists', () => {
    const cart = createCart(sessionStorage);
    cart.clear();
    cart.add(kb);
    cart.add(kb);
    cart.add({ id: 'ms-02', name: 'Mouse', priceCents: 1999 });
    expect(cart.count()).toBe(3);
    expect(cart.totalCents()).toBe(2 * 8999 + 1999);
    expect(createCart(sessionStorage).lines()).toEqual(cart.lines()); // a reload sees the same cart
  });
  it('keeps quantities between 1 and 99', () => {
    const cart = createCart(sessionStorage);
    cart.clear();
    cart.add(kb);
    cart.setQuantity('kb-01', 500);
    expect(cart.lines()[0]?.quantity).toBe(99);
    cart.setQuantity('kb-01', 0);
    expect(cart.lines()[0]?.quantity).toBe(1);
    cart.setQuantity('kb-01', Number.NaN);
    expect(cart.lines()[0]?.quantity).toBe(1);
  });
  it(`refuses a ${MAX_LINES + 1}st different product (the API's limit)`, () => {
    const cart = createCart(sessionStorage);
    cart.clear();
    for (let i = 0; i < MAX_LINES; i++) expect(cart.add({ id: `p-${i}`, name: `P${i}`, priceCents: 1 })).toBe(true);
    expect(cart.add({ id: 'one-more', name: 'X', priceCents: 1 })).toBe(false);
  });
  it('ignores tampered or broken stored data', () => {
    localStorage.setItem('shop.cart', JSON.stringify([{ productId: 'ok-1', name: 'OK', priceCents: 100, quantity: 2 }, { productId: '<script>', name: 'x', priceCents: -1, quantity: 1e9 }]));
    expect(createCart(localStorage).lines()).toEqual([{ productId: 'ok-1', name: 'OK', priceCents: 100, quantity: 2 }]);
    localStorage.setItem('shop.cart', '{not json');
    expect(createCart(localStorage).lines()).toEqual([]);
  });
});

describe('checkout Idempotency-Key', () => {
  const lines = [{ productId: 'kb-01', name: 'K', priceCents: 1, quantity: 2 }];
  it('same cart -> same key (a retry), until forgotten', () => {
    sessionStorage.clear();
    let n = 0;
    const newKey = () => `key-${++n}`;
    expect(checkoutKey(lines, sessionStorage, newKey)).toBe('key-1');
    expect(checkoutKey(lines, sessionStorage, newKey)).toBe('key-1');
    forgetCheckoutKey(sessionStorage);
    expect(checkoutKey(lines, sessionStorage, newKey)).toBe('key-2');
  });
  it('a changed cart -> a new key (a different order)', () => {
    sessionStorage.clear();
    let n = 0;
    const newKey = () => `key-${++n}`;
    checkoutKey(lines, sessionStorage, newKey);
    expect(checkoutKey([{ ...lines[0]!, quantity: 3 }], sessionStorage, newKey)).toBe('key-2');
    expect(cartFingerprint(lines)).toBe('kb-01x2');
  });
});

describe('api client', () => {
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

  it('sends the token, the Idempotency-Key and JSON; reads replays', async () => {
    const fetchFn = vi.fn(async () => json(201, { id: 'o1' }, { 'x-request-id': 'rid-1', 'idempotent-replayed': 'true' }));
    const api = createApi('/api', fetchFn as unknown as typeof fetch);
    const r = await api.placeOrder([{ productId: 'kb-01', quantity: 1 }], 'tok', 'key-1');
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/orders');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ authorization: 'Bearer tok', 'idempotency-key': 'key-1', 'content-type': 'application/json' });
    expect(JSON.parse(init.body as string)).toEqual({ items: [{ productId: 'kb-01', quantity: 1 }] });
    expect(r).toEqual({ data: { id: 'o1' }, requestId: 'rid-1', replayed: true });
  });
  it('turns the contract Error into an ApiError with the request ID', async () => {
    const api = createApi('/api', (async () => json(504, { error: { code: 'PAYMENT_TIMEOUT', message: 'too slow', requestId: 'rid-504' } })) as unknown as typeof fetch);
    await expect(api.listOrders('t')).rejects.toMatchObject({ status: 504, code: 'PAYMENT_TIMEOUT', message: 'too slow', requestId: 'rid-504' });
  });
  it('falls back to the X-Request-Id header for non-JSON errors', async () => {
    const api = createApi('/api', (async () => new Response('<html>Bad gateway</html>', { status: 502, headers: { 'x-request-id': 'rid-h' } })) as unknown as typeof fetch);
    await expect(api.listProducts()).rejects.toMatchObject({ status: 502, code: 'HTTP_502', requestId: 'rid-h' });
  });
  it('no answer at all -> status 0, NETWORK_ERROR', async () => {
    const api = createApi('/api', (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch);
    const err = await api.listProducts().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 0, code: 'NETWORK_ERROR', requestId: null });
  });
  it('encodes search terms', async () => {
    const fetchFn = vi.fn(async () => json(200, { items: [] }));
    await createApi('/api', fetchFn as unknown as typeof fetch).listProducts('a&b=c');
    expect((fetchFn.mock.calls[0] as unknown as [string])[0]).toBe('/api/products?q=a%26b%3Dc');
  });
});
