import { useEffect, useState } from 'react';
import type { Order } from '../api';
import { useApp } from '../app-context';
import { ErrorBox } from '../ErrorBox';
import { formatCents } from '../money';
import { Link, useLocation } from '../router';

const STATUS: Record<Order['status'], string> = {
  paid: 'Paid',
  payment_declined: 'Payment declined',
  payment_error: 'Payment failed',
};

function NeedsLogin() {
  const { auth } = useApp();
  const { path } = useLocation();
  return (
    <section>
      <p>Log in to see your orders.</p>
      <button type="button" onClick={() => void auth.login(path)}>
        Log in
      </button>
    </section>
  );
}

export function OrdersPage() {
  const { api, session } = useApp();
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    if (!session) return;
    api.listOrders(session.accessToken).then((r) => setOrders(r.data.items), setError);
  }, [api, session]);

  if (!session) return <NeedsLogin />;
  return (
    <section>
      <h1>My Orders</h1>
      {error !== null && <ErrorBox error={error} />}
      {orders === null && error === null && <p className="muted">Loading…</p>}
      {orders?.length === 0 && <p className="muted">No orders yet.</p>}
      <ul className="orders">
        {orders?.map((o) => (
          <li key={o.id}>
            <Link to={`/orders/${o.id}`}>{new Date(o.createdAt).toLocaleString()}</Link>
            <span className={`status status-${o.status}`}>{STATUS[o.status]}</span>
            <span>{formatCents(o.totalCents)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function OrderPage({ id }: { id: string }) {
  const { api, session } = useApp();
  const { query } = useLocation();
  const [order, setOrder] = useState<Order | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    if (!session) return;
    api.getOrder(id, session.accessToken).then((r) => setOrder(r.data), setError);
  }, [api, session, id]);

  if (!session) return <NeedsLogin />;
  return (
    <section>
      {query.get('placed') === '1' && (
        <p className="notice" role="status">
          Thank you! Your order is placed.
          {query.get('replayed') === '1' && ' (It had already gone through: you were charged once.)'}
        </p>
      )}
      <h1>Order</h1>
      {error !== null && <ErrorBox error={error} />}
      {order && (
        <>
          <p>
            <span className={`status status-${order.status}`}>{STATUS[order.status]}</span>{' '}
            <span className="muted">{new Date(order.createdAt).toLocaleString()}</span>
          </p>
          <table className="cart">
            <tbody>
              {order.items.map((i) => (
                <tr key={i.productId + i.quantity}>
                  <td>{i.name}</td>
                  <td>
                    {i.quantity} × {formatCents(i.unitPriceCents)}
                  </td>
                  <td>{formatCents(i.lineTotalCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="total">
            Total: <strong>{formatCents(order.totalCents)}</strong>
          </p>
          <p className="muted">Order ID {order.id}</p>
        </>
      )}
      <Link to="/orders">All my orders</Link>
    </section>
  );
}
