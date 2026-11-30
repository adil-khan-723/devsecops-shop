import { useState, useSyncExternalStore } from 'react';
import { ApiError } from '../api';
import { useApp } from '../app-context';
import { checkoutKey, forgetCheckoutKey, MAX_QUANTITY } from '../cart';
import { ErrorBox } from '../ErrorBox';
import { formatCents } from '../money';
import { Link, navigate } from '../router';

export function CartPage() {
  const { api, cart, session, auth, refreshSession } = useApp();
  const lines = useSyncExternalStore(cart.subscribe, cart.lines);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  if (lines.length === 0) {
    return (
      <section>
        <h1>Your cart</h1>
        <p className="muted">Your cart is empty.</p>
        <Link to="/">Browse the catalog</Link>
      </section>
    );
  }

  const placeOrder = async () => {
    if (!session) {
      await auth.login('/cart'); // back here after logging in
      return;
    }
    setBusy(true);
    setError(null);
    const key = checkoutKey(lines);
    try {
      const { data, replayed } = await api.placeOrder(
        lines.map((l) => ({ productId: l.productId, quantity: l.quantity })),
        session.accessToken,
        key,
      );
      forgetCheckoutKey();
      cart.clear();
      navigate(`/orders/${data.id}?placed=1${replayed ? '&replayed=1' : ''}`);
    } catch (e) {
      // No answer at all: keep the key, so "Try again" can't charge twice.
      // Login expired: keep it too (nothing happened yet).
      // Any real answer (declined, failed, ...): that order exists; a new try is a new order.
      if (e instanceof ApiError && e.status !== 0 && e.status !== 401) forgetCheckoutKey();
      if (e instanceof ApiError && e.status === 401) await refreshSession();
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const unsure = error instanceof ApiError && error.status === 0;
  return (
    <section>
      <h1>Your cart</h1>
      <table className="cart">
        <thead>
          <tr>
            <th>Product</th>
            <th>Price</th>
            <th>Quantity</th>
            <th>Total</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.productId}>
              <td>{l.name}</td>
              <td>{formatCents(l.priceCents)}</td>
              <td>
                <input
                  type="number"
                  min={1}
                  max={MAX_QUANTITY}
                  value={l.quantity}
                  aria-label={`Quantity of ${l.name}`}
                  onChange={(e) => cart.setQuantity(l.productId, Number(e.target.value))}
                  disabled={busy}
                />
              </td>
              <td>{formatCents(l.priceCents * l.quantity)}</td>
              <td>
                <button type="button" className="link" onClick={() => cart.remove(l.productId)} disabled={busy}>
                  Remove
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="total">
        Estimated total: <strong>{formatCents(cart.totalCents())}</strong>
        <span className="muted"> (the final price is set by the shop when you order)</span>
      </p>
      {error !== null && (
        <ErrorBox error={error}>
          {unsure && <p>We're not sure your order went through. Trying again is safe: you won't be charged twice.</p>}
          {error instanceof ApiError && error.status === 401 && <p>Your login has expired. Log in again to place your order.</p>}
        </ErrorBox>
      )}
      <button type="button" className="primary" onClick={() => void placeOrder()} disabled={busy}>
        {busy ? 'Placing order…' : error ? 'Try again' : session ? 'Place order' : 'Log in to place order'}
      </button>
    </section>
  );
}
