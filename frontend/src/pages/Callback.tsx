import { useEffect, useState } from 'react';
import { useApp } from '../app-context';
import type { Auth } from '../auth';
import { ErrorBox } from '../ErrorBox';
import { navigate } from '../router';

// The login code in the URL can be used only once. React's StrictMode runs
// effects twice in development, so the exchange is remembered and shared.
const exchanges = new WeakMap<Auth, Promise<string>>();

export function CallbackPage() {
  const { auth, refreshSession } = useApp();
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let exchange = exchanges.get(auth);
    if (!exchange) {
      exchange = auth.completeLogin();
      exchanges.set(auth, exchange);
    }
    exchange
      .then(async (returnTo) => {
        await refreshSession();
        navigate(returnTo, { replace: true }); // replace: the code must not stay in the history
      })
      .catch(setError);
  }, [auth, refreshSession]);
  return error !== null ? <ErrorBox error={new Error('Login failed. Please try again.')} /> : <p className="muted">Logging you in…</p>;
}
