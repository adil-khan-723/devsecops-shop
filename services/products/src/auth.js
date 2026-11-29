// JWT verification. API Gateway already checked the token; the service checks
// it again (defence in depth): if someone reaches the service without going
// through the gateway, they still need a valid token.
//
// Tokens are Cognito ACCESS tokens (locally, mock-oauth2-server issues tokens
// with the same claims). What a valid one looks like:
//   iss         our user pool's URL            (JWT_ISSUER)
//   token_use   "access"                       (an ID token is for the browser, not for APIs)
//   client_id   one of our app clients         (JWT_CLIENT_IDS; access tokens have no "aud")
//   sub         the user's ID
//   scope       "openid email shop/orders.read ..."  (space-separated)
//   cognito:groups  ["admin"] for admins
//   exp         expiry; signed with RS256 by a key published at the JWKS URL

import { createRemoteJWKSet, jwtVerify } from 'jose';
import { sendError } from './errors.js';

export class AuthError extends Error {}

/** The IdP's public keys, fetched from its JWKS URL and cached. */
export function remoteKeys(jwksUrl) {
  return createRemoteJWKSet(new URL(jwksUrl), {
    timeoutDuration: 2000, //  don't hang a request on a slow IdP
    cooldownDuration: 30_000, // refetch at most every 30 s (an unknown key ID triggers a refetch)
    cacheMaxAge: 10 * 60_000, // and at least every 10 min, to pick up key rotation
  });
}

/**
 * @param {object} opts
 * @param {string} opts.issuer
 * @param {string[]} opts.clientIds
 * @param {Function} opts.keys  from remoteKeys(), or a local key set in tests
 * @returns {(token: string) => Promise<{ sub: string, clientId: string, scopes: string[], groups: string[] }>}
 */
export function createVerifier({ issuer, clientIds, keys }) {
  return async function verify(token) {
    const { payload } = await jwtVerify(token, keys, {
      issuer,
      algorithms: ['RS256'], // never "none", never HS256 (which would accept a token "signed" with the public key)
      clockTolerance: 30, //    allow 30 s of clock difference between servers
      requiredClaims: ['sub', 'exp', 'token_use', 'client_id'],
    });
    if (payload.token_use !== 'access') throw new AuthError(`token_use is "${payload.token_use}", expected "access"`);
    if (!clientIds.includes(payload.client_id)) throw new AuthError('token was issued to an unknown client');
    return {
      sub: payload.sub,
      clientId: payload.client_id,
      scopes: typeof payload.scope === 'string' ? payload.scope.split(' ').filter(Boolean) : [],
      groups: Array.isArray(payload['cognito:groups']) ? payload['cognito:groups'] : [],
    };
  };
}

// jose's error codes for "this token is bad" (the caller's problem -> 401).
// Anything else (IdP unreachable, JWKS timeout) is our problem -> 503.
const BAD_TOKEN = new Set([
  'ERR_JWT_EXPIRED',
  'ERR_JWT_CLAIM_VALIDATION_FAILED',
  'ERR_JWT_INVALID',
  'ERR_JWS_INVALID',
  'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
  'ERR_JOSE_ALG_NOT_ALLOWED',
  'ERR_JOSE_NOT_SUPPORTED',
  'ERR_JWKS_NO_MATCHING_KEY',
  'ERR_JWKS_MULTIPLE_MATCHING_KEYS',
]);

/**
 * A Fastify onRequest hook that lets a request through only with a valid token
 * and, if asked, a group or a scope. Sets req.user.
 *   401 = "who are you?" (no token, bad token)     -> log in again
 *   403 = "I know you, but you may not do this"    -> logging in again won't help
 */
export function requireAuth(verify, { group, scope } = {}) {
  return async function authenticate(req, reply) {
    const match = /^Bearer ([A-Za-z0-9._~+/=-]+)$/i.exec(req.headers.authorization ?? '');
    if (!match) {
      reply.header('www-authenticate', 'Bearer');
      return sendError(reply, 401, 'UNAUTHORIZED', 'missing or malformed bearer token');
    }

    let user;
    try {
      user = await verify(match[1]);
    } catch (err) {
      if (err instanceof AuthError || BAD_TOKEN.has(err.code)) {
        // The reason goes to the log only: telling the caller exactly what was
        // wrong with a forged token helps the forger.
        req.log.info({ reason: err.message }, 'rejected token');
        reply.header('www-authenticate', 'Bearer error="invalid_token"');
        return sendError(reply, 401, 'UNAUTHORIZED', 'invalid or expired token');
      }
      req.log.error({ err }, 'cannot verify tokens: identity provider unreachable?');
      return sendError(reply, 503, 'AUTH_UNAVAILABLE', 'cannot verify the token right now, try again shortly');
    }

    req.user = user;
    req.log = req.log.child({ user_id: user.sub }); // every later log line for this request names the user

    if (group && !user.groups.includes(group)) {
      req.log.info({ required_group: group }, 'forbidden: missing group');
      return sendError(reply, 403, 'FORBIDDEN', 'not allowed');
    }
    if (scope && !user.scopes.includes(scope)) {
      req.log.info({ required_scope: scope }, 'forbidden: missing scope');
      return sendError(reply, 403, 'FORBIDDEN', 'not allowed');
    }
  };
}
