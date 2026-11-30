import { createContext, useContext } from 'react';
import type { Api } from './api';
import type { Auth, Session } from './auth';
import type { Cart } from './cart';
import type { AppConfig } from './config';

export interface AppServices {
  config: AppConfig;
  auth: Auth;
  api: Api;
  cart: Cart;
  session: Session | null;
  /** Re-reads the session (after login, logout, or a 401). */
  refreshSession(): Promise<void>;
}

export const AppContext = createContext<AppServices | null>(null);

export function useApp(): AppServices {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp() outside <App>');
  return ctx;
}
