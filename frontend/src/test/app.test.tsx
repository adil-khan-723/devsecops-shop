// The app's screens, driven like a user would (Testing Library), with a fake
// login and a fake API.

import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type Api, type Order, type Product } from '../api';
import { App } from '../App';
import type { Auth, Session } from '../auth';
import { createCart } from '../cart';
import type { AppConfig } from '../config';

const config: AppConfig = { apiBase: '/api', oidc: { authority: 'https://idp.test', clientId: 'c', scope: 'openid' } };
const PRODUCTS: Product[] = [
  { id: 'kb-01', name: 'Mechanical Keyboard', description: 'Clicky', priceCents: 8999, currency: 'USD' },
  { id: 'ms-02', name: 'Travel Mouse', description: 'Small', priceCents: 1999, currency: 'USD' },
];
const ORDER: Order = {
  id: '11111111-1111-4111-8111-111111111111',
  status: 'paid',
  items: [{ productId: 'kb-01', name: 'Mechanical Keyboard', quantity: 1, unitPriceCents: 8999, lineTotalCents: 8999 }],
  totalCents: 8999,
  currency: 'USD',
  createdAt: '2026-11-30T10:00:00Z',
};
const customer: Session = { accessToken: 'tok', sub: 'oggy-customer-sub', email: 'oggy@example.test', groups: ['customer'], isAdmin: false };
const admin: Session = { ...customer, sub: 'oggy-admin-sub', groups: ['admin'], isAdmin: true };

function fakeAuth(session: Session | null): Auth & { login: ReturnType<typeof vi.fn> } {
  return {
    current: vi.fn(async () => session),
    login: vi.fn(async () => {}),
    completeLogin: vi.fn(async () => '/cart'),
    logout: vi.fn(async () => {}),
  };
}

function fakeApi(overrides: Partial<Api> = {}): Api & Record<keyof Api, ReturnType<typeof vi.fn>> {
  return {
    listProducts: vi.fn(async () => ({ data: { items: PRODUCTS }, requestId: 'r', replayed: false })),
    createProduct: vi.fn(async (p) => ({ data: { ...p, currency: 'USD' as const }, requestId: 'r', replayed: false })),
    placeOrder: vi.fn(async () => ({ data: ORDER, requestId: 'r', replayed: false })),
    listOrders: vi.fn(async () => ({ data: { items: [ORDER] }, requestId: 'r', replayed: false })),
    getOrder: vi.fn(async () => ({ data: ORDER, requestId: 'r', replayed: false })),
    ...overrides,
  } as Api & Record<keyof Api, ReturnType<typeof vi.fn>>;
}

function start(path: string, { session = null as Session | null, api = fakeApi(), auth = fakeAuth(session) } = {}) {
  window.history.pushState(null, '', path);
  const cart = createCart(localStorage);
  render(<App config={config} auth={auth} api={api} cart={cart} />);
  return { api, auth, cart, user: userEvent.setup() };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe('catalog', () => {
  it('lists products with prices; adding updates the cart count', async () => {
    const { user } = start('/');
    expect(await screen.findByText('Mechanical Keyboard')).toBeTruthy();
    expect(screen.getByText('$89.99')).toBeTruthy();
    await user.click(screen.getAllByRole('button', { name: 'Add to cart' })[0]!);
    expect(screen.getByRole('link', { name: 'Cart (1)' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('Mechanical Keyboard added');
  });

  it('searches through the API', async () => {
    const { user, api } = start('/');
    await screen.findByText('Travel Mouse');
    await user.type(screen.getByLabelText('Search products'), 'mouse');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(api.listProducts).toHaveBeenLastCalledWith('mouse'));
  });

  it('shows an API error with its request ID', async () => {
    start('/', { api: fakeApi({ listProducts: vi.fn(async () => Promise.reject(new ApiError(503, 'UNAVAILABLE', 'The shop is busy.', 'rid-503'))) }) });
    expect((await screen.findByRole('alert')).textContent).toContain('The shop is busy.');
    expect(screen.getByTestId('request-id').textContent).toBe('rid-503');
  });

  it('shows hostile product text as text (no script runs)', async () => {
    const evil = { ...PRODUCTS[0]!, name: '<img src=x onerror="alert(1)">', description: '<script>alert(1)</script>' };
    start('/', { api: fakeApi({ listProducts: vi.fn(async () => ({ data: { items: [evil] }, requestId: 'r', replayed: false })) }) });
    expect(await screen.findByText('<img src=x onerror="alert(1)">')).toBeTruthy();
    expect(document.querySelector('main img, main script')).toBeNull();
  });
});

describe('cart and checkout', () => {
  const withCart = (cart: ReturnType<typeof createCart>) => {
    cart.add(PRODUCTS[0]!);
    cart.add(PRODUCTS[1]!);
    cart.setQuantity('ms-02', 2);
  };

  it('not logged in: "Place order" goes to login and comes back to the cart', async () => {
    const auth = fakeAuth(null);
    const { user, cart } = start('/cart', { auth });
    act(() => withCart(cart));
    await user.click(await screen.findByRole('button', { name: 'Log in to place order' }));
    expect(auth.login).toHaveBeenCalledWith('/cart');
  });

  it('logged in: places the order with an Idempotency-Key and shows it', async () => {
    const api = fakeApi();
    const { user, cart } = start('/cart', { session: customer, api });
    act(() => withCart(cart));
    expect(await screen.findByText('$129.97')).toBeTruthy(); // 89.99 + 2 x 19.99
    await user.click(screen.getByRole('button', { name: 'Place order' }));
    await waitFor(() => expect(window.location.pathname).toBe(`/orders/${ORDER.id}`));
    const [items, token, key] = api.placeOrder.mock.calls[0]!;
    expect(items).toEqual([{ productId: 'kb-01', quantity: 1 }, { productId: 'ms-02', quantity: 2 }]);
    expect(token).toBe('tok');
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    expect(await screen.findByText(/Your order is placed/)).toBeTruthy();
    expect(cart.count()).toBe(0);
  });

  it('no answer at all: shows reassurance, and "Try again" re-sends the SAME key', async () => {
    const placeOrder = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(0, 'NETWORK_ERROR', 'Could not reach the shop.', null))
      .mockResolvedValueOnce({ data: ORDER, requestId: 'r', replayed: true });
    const { user, cart } = start('/cart', { session: customer, api: fakeApi({ placeOrder }) });
    act(() => withCart(cart));
    await user.click(await screen.findByRole('button', { name: 'Place order' }));
    expect((await screen.findByRole('alert')).textContent).toContain("you won't be charged twice");
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(placeOrder).toHaveBeenCalledTimes(2));
    expect(placeOrder.mock.calls[1]![2]).toBe(placeOrder.mock.calls[0]![2]);
    expect(await screen.findByText(/It had already gone through: you were charged once/)).toBeTruthy();
  });

  it('payments too slow (504): shows the request ID; a new try is a NEW order (new key)', async () => {
    const placeOrder = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(504, 'PAYMENT_TIMEOUT', 'The payment service did not answer in time.', 'rid-slow'))
      .mockResolvedValueOnce({ data: ORDER, requestId: 'r', replayed: false });
    const { user, cart } = start('/cart', { session: customer, api: fakeApi({ placeOrder }) });
    act(() => withCart(cart));
    await user.click(await screen.findByRole('button', { name: 'Place order' }));
    expect(await screen.findByTestId('request-id')).toBeTruthy();
    expect(screen.getByTestId('request-id').textContent).toBe('rid-slow');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(placeOrder).toHaveBeenCalledTimes(2));
    expect(placeOrder.mock.calls[1]![2]).not.toBe(placeOrder.mock.calls[0]![2]);
  });

  it('expired login (401): asks to log in again and keeps the cart', async () => {
    const placeOrder = vi.fn().mockRejectedValueOnce(new ApiError(401, 'UNAUTHORIZED', 'invalid or expired token', 'rid-401'));
    const { user, cart } = start('/cart', { session: customer, api: fakeApi({ placeOrder }) });
    act(() => withCart(cart));
    await user.click(await screen.findByRole('button', { name: 'Place order' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Your login has expired');
    expect(cart.count()).toBe(3);
  });
});

describe('My Orders', () => {
  it('asks for login when logged out', async () => {
    start('/orders');
    expect(await screen.findByText('Log in to see your orders.')).toBeTruthy();
  });

  it('lists my orders with their status', async () => {
    start('/orders', { session: customer });
    expect(await screen.findByText('Paid')).toBeTruthy();
    expect(screen.getByText('$89.99')).toBeTruthy();
  });

  it('shows one order (deep link)', async () => {
    const { api } = start(`/orders/${ORDER.id}`, { session: customer });
    expect(await screen.findByText('Total:')).toBeTruthy();
    expect(api.getOrder).toHaveBeenCalledWith(ORDER.id, 'tok');
  });
});

describe('admin', () => {
  it('the Admin link and page are only for admins (the API checks too)', async () => {
    start('/admin', { session: customer });
    expect(await screen.findByText('This page is for shop admins.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Admin' })).toBeNull();
  });

  it('validates the form before calling the API', async () => {
    const { user, api } = start('/admin', { session: admin });
    await user.type(await screen.findByLabelText('ID'), 'Bad_ID');
    await user.type(screen.getByLabelText('Name'), 'Mug');
    await user.type(screen.getByLabelText('Price (USD)'), '12.99');
    await user.click(screen.getByRole('button', { name: 'Add product' }));
    expect(screen.getByRole('alert').textContent).toContain('ID: 2–32 lowercase letters');
    expect(api.createProduct).not.toHaveBeenCalled();
  });

  it('adds a product with the price in cents', async () => {
    const { user, api } = start('/admin', { session: admin });
    await user.type(await screen.findByLabelText('ID'), 'mug-01');
    expect(screen.getByRole('link', { name: 'Admin' })).toBeTruthy(); // once the session has loaded
    await user.type(screen.getByLabelText('Name'), 'Shop Mug');
    await user.type(screen.getByLabelText('Price (USD)'), '12.5');
    await user.click(screen.getByRole('button', { name: 'Add product' }));
    await waitFor(() => expect(api.createProduct).toHaveBeenCalledWith({ id: 'mug-01', name: 'Shop Mug', description: '', priceCents: 1250 }, 'tok'));
    expect(within(await screen.findByRole('status')).getByText(/Added Shop Mug \(\$12\.50\)/)).toBeTruthy();
  });
});

describe('login callback', () => {
  it('finishes the login and goes back where the user was (replacing the URL with the code)', async () => {
    const auth = fakeAuth(customer);
    start('/callback?code=abc&state=xyz', { auth });
    await waitFor(() => expect(window.location.pathname).toBe('/cart'));
    expect(window.location.search).toBe('');
    expect(auth.completeLogin).toHaveBeenCalledTimes(1);
  });
});
