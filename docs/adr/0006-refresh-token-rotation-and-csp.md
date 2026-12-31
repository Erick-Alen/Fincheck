# ADR-0006: Refresh Token Rotation, Reuse Detection, Password Session Revocation, and Split CSP

- **Status:** Accepted
- **Date:** 2026-12-31
- **Spec:** [`.specs/features/refresh-token-rotation-csp/plan.md`](../../.specs/features/refresh-token-rotation-csp/plan.md)
- **Audit findings addressed:** `L3`, `M3`, `L1` (cookie credentials & CSRF) in [`docs/security/2026-12-28-baseline-audit.md`](../security/2026-12-28-baseline-audit.md)

## Context

After PR 1.1 (edge hardening) and PR 1.1b (OAuth identity & signup hardening), three session and browser-hardening gaps remained:

1. **L3 — Long-lived bearer JWT in `localStorage` without server-side revocation or CSP:** Access tokens lasted 24 hours (`expiresIn: '1d'`) and were stored in `localStorage.accessToken`. Any transient XSS could steal a 24-hour credential, `signOut` cleared only browser storage, and neither the API nor the SPA enforced strict Content Security Policies (`frontend/index.html` also used an inline `<script>` for theme initialization).
2. **M3 — `POST /users/me/password` left existing sessions alive and lacked recent-auth protection:** Updating or setting an initial password did not increment `tokenVersion`, set `passwordChangedAt`, or revoke sessions. On OAuth-only accounts (`password === null`), any valid bearer token—even one refreshed hours later—could set an initial password without proving recent authentication, and failed `currentPassword` attempts were not rate-limited per user.
3. **L1 — Cookie-scoped auth & multi-cookie preservation:** Moving session persistence to an `HttpOnly` refresh cookie requires tight cookie scoping, explicit CSRF protection on cookie-authenticated endpoints, and preserving multiple `Set-Cookie` headers on OAuth callbacks (`fincheck_oauth_nonce` clear + `fincheck_refresh_token` set).

## Decisions

### 1. `refresh_tokens` schema & opaque SHA-256 token format (Door 1)
- Add `refresh_tokens` (`RefreshToken` model) with `id`, `user_id` (`ON DELETE CASCADE`), `family_id`, unique `token_hash` (SHA-256 hex of a 32-byte `base64url` random secret), immutable `authenticated_at`, `expires_at`, `revoked_at`, unique self-FK `replaced_by_id` (`ON DELETE SET NULL`), and `created_at`.
- Shorten access token TTL to `ACCESS_TOKEN_TTL` (default `15m`) and include `authTime` (Unix epoch seconds of `authenticated_at`) in the JWT payload.
- Store access tokens exclusively in JavaScript memory (`frontend/src/app/services/tokenStore.ts`), remove `storageKeys.ACCESS_TOKEN`, and scrub any legacy `localStorage.accessToken` key on `AuthProvider` mount.

### 2. Refresh cookie scoping & multi-cookie helper (Door 2)
- Issue `fincheck_refresh_token` with `HttpOnly; SameSite=Lax; Path=/auth; Max-Age=<remainingSeconds>` (plus `Secure` when `req.secure || NODE_ENV === 'production'`) on all five public login routes (`signin`, `verify-email`, `oauth/:provider/callback`, `otp/verify`, `reactivate`), on `POST /auth/refresh`, and on `POST /users/me/password`.
- Introduce `api/src/shared/http/cookies.ts` (`setCookieHeader`) to replace only matching cookie names while preserving sibling `Set-Cookie` headers so `POST /auth/oauth/:provider/callback` emits both `fincheck_oauth_nonce=; Max-Age=0` and `fincheck_refresh_token=<token>`.
- Same-site frontend/API deployment remains required (shared with PR 1.1b).

### 3. Strict 0ms single-use rotation, reuse detection & session ceiling (Door 3)
- `POST /auth/refresh` locks the presented token row with `SELECT … FOR UPDATE`.
- Valid tokens rotate linearly within the same `family_id`, preserving `authenticated_at`, under a 7-day sliding TTL (`REFRESH_TOKEN_TTL_SECONDS`) capped at a 30-day absolute lifetime (`REFRESH_SESSION_MAX_SECONDS`) from `authenticated_at`.
- Replaying any previously rotated token (`replaced_by_id IS NOT NULL`) revokes all remaining active rows in that `family_id`. When `revokedCount > 0`, `users.token_version` is incremented in the same transaction so attacker-minted 15-minute access tokens fail `AuthGuard` immediately (`401`), while unaffected devices on other families recover silently via their own refresh cookies. Repeated replays against an already-dead family (`revokedCount === 0`) do not re-increment `token_version`.
- Refresh is permitted during the 30-day account-deletion grace period (`deletedAt !== null && scheduledPurgeAt > now`) while `AuthGuard` continues enforcing read-only mode; purge-expired accounts fail `401` and have their family revoked.
- **Conscious tradeoff (0ms single-use vs replay grace window):** Within one tab, `httpClient`'s single-flight `refreshAccessToken()` coalesces concurrent `401` retries and StrictMode double-mounts into a single request. Across two tabs refreshing at the exact same millisecond after expiry, strict 0ms single-use treats the second stale cookie as reuse and forces a clean re-login. We deliberately reject a multi-second replay grace window because a grace window lets an attacker race a stolen refresh token undetected.

### 4. CSRF defense on cookie-authenticated routes (Door 4)
- `POST /auth/refresh` and `POST /auth/signout` require header `X-Fincheck-CSRF: 1` and validate `Origin` (when present) against `ALLOWED_ORIGINS` before touching database state, returning `403 { code: 'CSRF_CHECK_FAILED' }` on failure.
- `POST /auth/signout` revokes only the presented cookie's `family_id` (never bumping `token_version`), clears `fincheck_refresh_token`, and returns `204` idempotently even when the access token is expired or no cookie is present. The frontend broadcasts `{ type: 'signed_out' }` over `BroadcastChannel('fincheck:auth')` for immediate cross-tab signout.

### 5. `POST /users/me/password` session revocation & recent-auth gate (Door 5)
- `UsersService.setPassword` atomically increments `tokenVersion`, sets `passwordChangedAt`, revokes all active `RefreshToken` rows for the user, creates one fresh session family for the caller, sets `fincheck_refresh_token`, and returns `200 { message, accessToken }`.
- For initial password creation (`user.password === null`), `setPassword` requires `authTime` within `REAUTH_WINDOW_SECONDS` (default `900s` = 15m), rejecting stale sessions with `403 { code: 'REAUTH_REQUIRED' }`.
- Failed `currentPassword` attempts are rate-limited per user (`5` failures per `15m` → `429`) alongside `@Throttle` (`10/60s`).
- `resetPassword` and `confirmAccountDeletion` revoke all active `RefreshToken` rows inside their existing transactions and clear `fincheck_refresh_token`. `AuthGuard` continues checking `tokenVersion` and `passwordChangedAt` before `deletedAt`.

### 6. Split API/Swagger CSP & strict production SPA CSP (Door 6)
- API (`api/src/app.setup.ts`): enforce `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` globally on JSON endpoints, and a Swagger-scoped policy (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`, without `upgrade-insecure-requests`) on `/docs` and `/docs/*`.
- Frontend: externalize the synchronous theme bootstrap script from `frontend/index.html` to `frontend/public/theme-init.js`. Build CSP via `frontend/csp.ts` (`buildFrontendCsp`): production enforces `script-src 'self'` (injected as `<meta>` during `vite build` without `frame-ancestors`, and served as HTTP header by `vite preview` with `frame-ancestors 'none'`); dev server permits `'unsafe-inline'` and `ws:`/`wss:` only in `development` for React Refresh HMR.

## Consequences

- Returning users upgrading from `localStorage.accessToken` sign in once cleanly after the legacy key is scrubbed on boot.
- Production reverse proxies / CDNs serving the static SPA should mirror `buildFrontendCsp({ isDev: false, apiUrl, forMeta: false })` as an HTTP header so `frame-ancestors 'none'` is enforced at the edge.
- Structured JSON logs (`session_issued`, `refresh_token_rotated`, `refresh_token_reuse_detected`, `refresh_token_rejected`, `auth_csrf_rejected`, `session_signed_out`, `password_updated`, `password_set_reauth_required`) never emit raw tokens, hashes, cookies, or passwords; persistent `audit_logs` storage follows in PR 1.3.
