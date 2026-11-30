import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { Api } from './api';
import { AppContext, useApp, type AppServices } from './app-context';
import type { Auth, Session } from './auth';
import type { Cart } from './cart';
import type { AppConfig } from './config';
import { Link, match, useLocation } from './router';
import { AdminPage } from './pages/Admin';
import { CallbackPage } from './pages/Callback';
import { CartPage } from './pages/Cart';
import { CatalogPage } from './pages/Catalog';
import { OrderPage, OrdersPage } from './pages/Orders';

export function App({ config, auth, api, cart }: { config: AppConfig; auth: Auth; api: Api; cart: Cart }) {
  const [session, setSession] = useState<Session | null>(null);
  const [checked, setChecked] = useState(false);
  const refreshSession = useCallback(async () => {
    setSession(await auth.current().catch(() => null));
    setChecked(true);
  }, [auth]);
  useEffect(() => {
    void refreshSession();
  }, [refreshSession]);

  const services = useMemo<AppServices>(() => ({ config, auth, api, cart, session, refreshSession }), [config, auth, api, cart, session, refreshSession]);
  return (
    <AppContext.Provider value={services}>
      <Header />
      <main>{checked ? <Routes /> : <p className="muted">Loading…</p>}</main>
    </AppContext.Provider>
  );
}

function Header() {
  const { cart, session, auth, refreshSession } = useApp();
  const count = useSyncExternalStore(cart.subscribe, cart.count);
  const { path } = useLocation();
  return (
    <header className="topbar">
      <Link to="/" className="brand">
        DevSecOps Shop
      </Link>
      <nav>
        <Link to="/">Catalog</Link>
        <Link to="/cart">Cart ({count})</Link>
        {session && <Link to="/orders">My Orders</Link>}
        {session?.isAdmin && <Link to="/admin">Admin</Link>}
      </nav>
      <div className="account">
        {session ? (
          <>
            <span className="muted">{session.email ?? session.sub}</span>
            <button type="button" onClick={() => auth.logout().then(refreshSession)}>
              Log out
            </button>
          </>
        ) : (
          <button type="button" onClick={() => void auth.login(path)}>
            Log in
          </button>
        )}
      </div>
    </header>
  );
}

function Routes() {
  const { path } = useLocation();
  if (path === '/') return <CatalogPage />;
  if (path === '/cart') return <CartPage />;
  if (path === '/callback') return <CallbackPage />;
  if (path === '/orders') return <OrdersPage />;
  const order = match('/orders/:id', path);
  if (order?.id) return <OrderPage id={order.id} />;
  if (path === '/admin') return <AdminPage />;
  return (
    <section>
      <h1>Page not found</h1>
      <Link to="/">Back to the catalog</Link>
    </section>
  );
}
