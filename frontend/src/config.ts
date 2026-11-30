// The app's settings, loaded from /config.json at startup.
//
// Why at runtime and not at build time: one build (one set of files) runs in
// every environment, the way one Docker image does. Only config.json differs:
// docker-compose mounts the local one; the staging deploy writes one from
// Terraform outputs (Cognito's issuer and the frontend app client ID).
// Nothing in it is secret: a browser app can't keep secrets, which is why
// login uses PKCE instead of a client secret.

export interface AppConfig {
  /** Where the API is. Always a path on this same site: same origin, so no CORS. */
  apiBase: string;
  oidc: {
    /** The identity provider (issuer) URL: Cognito, or mock-oauth2-server locally. */
    authority: string;
    clientId: string;
    scope: string;
    /** Optional: the IdP's logout page (Cognito has no standard one in its discovery document). */
    logoutUrl?: string;
  };
}

export class ConfigError extends Error {}

export async function loadConfig(fetchFn: typeof fetch = fetch): Promise<AppConfig> {
  let res: Response;
  try {
    res = await fetchFn('/config.json', { cache: 'no-store' });
  } catch {
    throw new ConfigError('could not load /config.json (network error)');
  }
  if (!res.ok) throw new ConfigError(`could not load /config.json (HTTP ${res.status})`);
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    throw new ConfigError('/config.json is not valid JSON');
  }
  return parseConfig(raw);
}

/** Fails loudly on a wrong config: better a clear error page than a half-working shop. */
export function parseConfig(raw: unknown): AppConfig {
  const obj = (v: unknown, name: string): Record<string, unknown> => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new ConfigError(`config: ${name} must be an object`);
    return v as Record<string, unknown>;
  };
  const str = (v: unknown, name: string): string => {
    if (typeof v !== 'string' || v.trim() === '') throw new ConfigError(`config: ${name} must be a non-empty string`);
    return v;
  };
  const httpUrl = (v: unknown, name: string): string => {
    const s = str(v, name);
    let u: URL;
    try {
      u = new URL(s);
    } catch {
      throw new ConfigError(`config: ${name} must be an http(s) URL`);
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ConfigError(`config: ${name} must be an http(s) URL`);
    return s;
  };

  const top = obj(raw, 'the file');
  const oidc = obj(top.oidc, 'oidc');
  const apiBase = str(top.apiBase, 'apiBase');
  if (!apiBase.startsWith('/') || apiBase.startsWith('//')) {
    throw new ConfigError('config: apiBase must be a path on this site, like "/api" (same origin, no CORS)');
  }
  const scope = str(oidc.scope, 'oidc.scope');
  if (!scope.split(' ').includes('openid')) throw new ConfigError('config: oidc.scope must include "openid"');
  return {
    apiBase: apiBase.replace(/\/$/, ''),
    oidc: {
      authority: httpUrl(oidc.authority, 'oidc.authority'),
      clientId: str(oidc.clientId, 'oidc.clientId'),
      scope,
      ...(oidc.logoutUrl === undefined ? {} : { logoutUrl: httpUrl(oidc.logoutUrl, 'oidc.logoutUrl') }),
    },
  };
}
