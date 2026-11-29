// Real JWTs for tests: a fresh RSA key pair per test file, tokens shaped like
// Cognito access tokens. The service verifies them exactly as in production.

import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { REQUIRED_ENV } from './helpers.js';

export async function tokenKit() {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };

  /**
   * Signs a token. `claims` override the defaults (a customer's access token);
   * set a claim to undefined to leave it out.
   */
  async function sign(claims = {}, { key = privateKey, kid = 'test-key', alg = 'RS256', exp } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iss: REQUIRED_ENV.JWT_ISSUER,
      sub: 'oggy-customer-sub',
      token_use: 'access',
      client_id: 'frontend-client',
      scope: 'openid email shop/orders.read shop/orders.write',
      'cognito:groups': ['customer'],
      iat: now,
      exp: exp ?? now + 300,
      ...claims,
    };
    return new SignJWT(payload).setProtectedHeader({ alg, kid }).sign(key);
  }

  return {
    jwk,
    keys: createLocalJWKSet({ keys: [jwk] }),
    sign,
    customer: () => sign(),
    admin: () => sign({ sub: 'oggy-admin-sub', 'cognito:groups': ['admin'] }),
    // Client-credentials tokens have no user: sub is the client, no groups.
    partner: () =>
      sign({ sub: 'partner-client', client_id: 'partner-client', scope: 'shop/partner.read', 'cognito:groups': undefined }),
  };
}

/** An unsigned token with alg "none": the classic JWT forgery. */
export function unsignedToken(claims) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.`;
}
