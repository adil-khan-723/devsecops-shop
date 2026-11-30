# frontend

The shop's web app (React 19 + Vite 8 + TypeScript): catalog, cart, checkout, My Orders, admin "add product". It builds to static files (`dist/`), which CloudFront serves from a private S3 bucket in staging; the API is on the same site under `/api`, so there's no CORS.

## Pages
| Path | What |
|---|---|
| `/` | Catalog with search; "Add to cart" |
| `/cart` | Cart and checkout (`POST /api/orders` with an Idempotency-Key) |
| `/orders`, `/orders/{id}` | My Orders (logged in) |
| `/admin` | Add a product (only shown to group `admin`; the API checks again) |
| `/callback` | Where the identity provider sends the browser back after login |

Real paths, not `#` URLs: the edge (CloudFront / Caddy) serves `index.html` for any path without a file extension, so deep links and reloads work.

## Login
OIDC Authorization Code + **PKCE** (`oidc-client-ts`): a public app can't keep a client secret, so it proves it started the login with a one-time code verifier that never leaves the tab. Tokens are kept in `sessionStorage` (gone when the tab closes). The access token goes to the API as `Authorization: Bearer …`. Admin status is read from the token's `cognito:groups` claim for the UI only; the services verify the token and the group themselves.

## Configuration: `/config.json` at runtime
One build runs in every environment; only `config.json` changes (docker-compose mounts one; the staging deploy writes one from Terraform outputs). It's validated at startup: a wrong file shows a clear error page.
```json
{
  "apiBase": "/api",
  "oidc": {
    "authority": "https://cognito-idp.ap-south-1.amazonaws.com/<pool-id>",
    "clientId": "<frontend app client id>",
    "scope": "openid email shop/orders.read shop/orders.write",
    "logoutUrl": "optional: the IdP's logout page"
  }
}
```
Nothing in it is secret. `config/local.json` is the local one; it's served at `/config.json` by `npm run dev` and is **not** part of `dist/`.

## Checkout and retries
The Idempotency-Key is one UUID per attempt to buy this cart:
- **No answer at all** (network error) → "Try again" re-sends the **same** key: the server finishes or replays, never charges twice.
- **Any real answer** (declined, payment failed, …) → that order exists; a new try uses a **new** key.
- A changed cart is a different order → new key.

Every error shows its **request ID**, the one ID that finds the request's logs and trace.

## Security notes
- No inline scripts or styles (classes only), so the Content-Security-Policy can forbid both. No `dangerouslySetInnerHTML`: product text is always shown as text (tested with hostile names).
- After login the app only returns to a path on this site (no open redirect).
- No source maps in the build. Only 5 packages ship to the browser (`react`, `react-dom`, `scheduler`, `oidc-client-ts`, `jwt-decode`); `.npmrc` blocks install scripts.

## Develop
```bash
npm ci
npm test            # 57 tests (Vitest + Testing Library)
npm run typecheck   # the app and the Node-side Vite config, separately
npm run dev         # http://localhost:5173, /api proxied to the local edge (API_PROXY, default http://localhost:8080)
npm run build       # -> dist/ (index.html + hashed assets)
```
