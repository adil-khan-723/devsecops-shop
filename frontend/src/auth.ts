// Login with OIDC: Authorization Code flow + PKCE, via oidc-client-ts.
//
// 1. login(): we send the browser to the identity provider's login page with a
//    one-time random "code verifier" HASH (the challenge). No password ever
//    touches this app.
// 2. The IdP redirects back to /callback?code=... ; completeLogin() trades the
//    code + the original verifier for tokens. Someone who steals the code from
//    the URL can't use it without the verifier, which never left this tab.
//    That's PKCE: what lets a public app (no client secret) log in safely.
// 3. The ACCESS token goes to our API in "Authorization: Bearer ...".
//
// Tokens live in sessionStorage: gone when the tab closes, not shared across
// tabs. Any script running on the page could read them, which is why the site
// sends a strict Content-Security-Policy and this app never injects raw HTML.

import { UserManager, WebStorageStateStore, type User } from 'oidc-client-ts';
import type { AppConfig } from './config';

export interface Session {
  accessToken: string;
  sub: string;
  email: string | null;
  /** From the access token's "cognito:groups". UI only: the API checks again. */
  groups: string[];
  isAdmin: boolean;
}

export interface Auth {
  /** The current session, or null (not logged in, or the token has expired). */
  current(): Promise<Session | null>;
  /** Off to the login page; comes back to `returnTo` afterwards. */
  login(returnTo: string): Promise<void>;
  /** On /callback: finishes the login, returns where to go next. */
  completeLogin(): Promise<string>;
  logout(): Promise<void>;
}

/** The claims of a JWT. NOT a verification: that's the API's job. For the UI only. */
export function decodeClaims(jwt: string): Record<string, unknown> {
  const payload = jwt.split('.')[1];
  if (!payload) return {};
  try {
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const claims: unknown = JSON.parse(json);
    return typeof claims === 'object' && claims !== null ? (claims as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function sessionFrom(user: User | null): Session | null {
  if (!user || user.expired || !user.access_token) return null;
  const claims = decodeClaims(user.access_token);
  const groups = Array.isArray(claims['cognito:groups']) ? claims['cognito:groups'].filter((g): g is string => typeof g === 'string') : [];
  return {
    accessToken: user.access_token,
    sub: user.profile.sub,
    email: typeof user.profile.email === 'string' ? user.profile.email : null,
    groups,
    isAdmin: groups.includes('admin'),
  };
}

/** Only same-site paths: never let a crafted login state send the user to another site. */
export function safeReturnTo(value: unknown): string {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') ? value : '/';
}

export function oidcAuth(cfg: AppConfig['oidc'], origin = window.location.origin): Auth {
  const manager = new UserManager({
    authority: cfg.authority,
    client_id: cfg.clientId,
    redirect_uri: `${origin}/callback`,
    post_logout_redirect_uri: origin,
    response_type: 'code', // Authorization Code; oidc-client-ts adds PKCE automatically
    scope: cfg.scope,
    userStore: new WebStorageStateStore({ store: window.sessionStorage }),
    automaticSilentRenew: false, // tokens last an hour; after that, log in again
    loadUserInfo: false,
  });

  return {
    current: async () => sessionFrom(await manager.getUser()),
    login: (returnTo) => manager.signinRedirect({ state: { returnTo: safeReturnTo(returnTo) } }),
    completeLogin: async () => {
      const user = await manager.signinRedirectCallback();
      return safeReturnTo((user.state as { returnTo?: unknown } | undefined)?.returnTo);
    },
    logout: async () => {
      await manager.removeUser(); // forget the tokens in this tab
      if (cfg.logoutUrl) window.location.assign(cfg.logoutUrl); // and end the IdP's own session, if configured
    },
  };
}
