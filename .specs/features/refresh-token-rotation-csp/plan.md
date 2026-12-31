# Refresh token rotation, reuse detection & CSP (PR 1.2 — L3, M3, L1)

Profile: full
Findings: `L3`, `M3`, `L1` (cookie CORS) in [`docs/security/2026-12-28-baseline-audit.md`](../../../docs/security/2026-12-28-baseline-audit.md)
Roadmap row: **1.2** in [`docs/roadmap.md`](../../../docs/roadmap.md)
Companion ADR (written during build): `docs/adr/0006-refresh-token-rotation-and-csp.md` (ADR-0005 was used for PR 1.1)

## Problem

Three related session and browser-hardening gaps remain after PR 1.1 and PR 1.1b:

1. **L3 — Long-lived bearer JWT in `localStorage` with no server-side revocation and no frontend CSP:** `AuthModule` signs access tokens with `expiresIn: '1d'` (`api/src/modules/auth/auth.module.ts:15`). The React app stores that JWT in `localStorage.accessToken` (`frontend/src/app/context/AuthContext.tsx:48`, `frontend/src/app/services/httpClient.ts:19`). Any XSS or rogue script in the origin can read `localStorage` and exfiltrate a 24-hour credential. Clicking **Sign out** only clears `localStorage` and never revokes the session on the server. The frontend serves no Content Security Policy (and `frontend/index.html` relies on an inline theme-init `<script>`), while the API uses default `helmet()` without a strict JSON-API vs Swagger `/docs` CSP split.
2. **M3 — `POST /users/me/password` does not revoke existing sessions or guard initial password creation:** `UsersService.setPassword` (`api/src/modules/users/users.service.ts:356-388`) updates only `users.password`. Unlike `resetPassword`, it does not increment `tokenVersion`, does not set `passwordChangedAt`, and has no server-side session family to revoke. A stolen token stays valid after the victim changes their password. Furthermore, when `user.password === null` (OAuth-only account), any valid bearer token — even one refreshed hours later — can set an initial password without proving recent authentication, and `currentPassword` checks are not rate-limited.
3. **L1 (cookie credentials & CSRF):** PR 1.1 already enabled `credentials: true` with an exact-origin `ALLOWED_ORIGINS` allowlist in `api/src/app.setup.ts`. Moving session persistence to an `HttpOnly` refresh cookie requires explicit cookie scoping (`Path=/auth`), CSRF defense on cookie-authenticated endpoints, and multi-`Set-Cookie` preservation on OAuth callbacks (which currently call `res.setHeader('Set-Cookie', …)`, overwriting earlier cookies).

When this ships:

- Access tokens expire in **15 minutes** and live **only in JavaScript memory** on the frontend (never in `localStorage` or `sessionStorage`).
- Persistent sessions use an opaque, SHA-256-hashed **rotating refresh token** stored in an `HttpOnly; SameSite=Lax; Path=/auth` cookie (`Secure` over TLS or in production), rotated on every `POST /auth/refresh` under a row lock (`FOR UPDATE`).
- Replaying any previously rotated refresh token revokes its **entire** `familyId` and increments `users.token_version` (immediately invalidating any attacker-minted 15-minute access token while unaffected devices on other families recover transparently via their own refresh cookies).
- `POST /auth/signout` revokes the current browser's refresh token family and clears the cookie, even if the access token has already expired.
- `POST /users/me/password` (`setPassword`) increments `tokenVersion`, sets `passwordChangedAt`, revokes all active refresh token families for the user, issues a fresh access token + refresh cookie to the caller, enforces recent interactive authentication (`authTime <= 15m`) for first-time password setup, and rate-limits password attempts.
- Strict Content Security Policies are enforced on both the API (strict `default-src 'none'` on JSON routes, dedicated Swagger policy on `/docs`) and the frontend (`script-src 'self'` in production with the theme bootstrap externalized to `/theme-init.js`).

## Threat model (what each change defeats)

| # | Attacker capability | Attack today | Defeated by |
| --- | --- | --- | --- |
| T1 | Runs transient XSS in the frontend origin | Reads `localStorage.accessToken` and steals a 24-hour credential that survives after the tab closes (L3) | Door 1 + Door 2 + Door 6 (in-memory 15m access token, `HttpOnly` refresh cookie unreadable by JS, strict `script-src 'self'` CSP) |
| T2 | Steals a refresh cookie (e.g., network/device/backup leak) and rotates it before or after the victim | Attacker maintains persistent access undetected | Door 3 (single-use rotation under `FOR UPDATE` + reuse detection revokes entire `familyId` and bumps `tokenVersion`, immediately killing attacker's active access token) |
| T3 | Triggers cross-site or sibling-subdomain POST to `/auth/refresh` or `/auth/signout` | Forces logout CSRF or burns/rotates victim's refresh token | Door 2 + Door 4 (`SameSite=Lax`, `Path=/auth`, required custom header `X-Fincheck-CSRF: 1`, and `Origin` allowlist check before touching DB) |
| T4 | Holds a stolen token/session while victim changes password via `POST /users/me/password` | Stolen token stays usable for up to 24h (M3) | Door 5 (`setPassword` increments `tokenVersion`, sets `passwordChangedAt`, revokes all refresh families, mints fresh session only for caller) |
| T5 | Holds an old refreshed session on an OAuth-only user (`password === null`) | Sets a backdoor password without re-authenticating (M3) | Door 5 (`authTime` preserved across refresh rotations; `setPassword` requires `now - authTime <= 15m` when `password === null`) |
| T6 | Uses a shared browser after victim clicks **Sign out** | Exfiltrated JWT remains valid on the server until natural expiry (L3) | Door 1 + Door 2 (`POST /auth/signout` revokes refresh family server-side and clears cookie; access token caps exposure to <= 15m) |
| T7 | Injects inline `<script>` or frames Fincheck in an attacker page | Executes arbitrary JS or clickjacks auth/financial flows (L3) | Door 6 (API `default-src 'none'; frame-ancestors 'none'`, dedicated `/docs` CSP, SPA production `script-src 'self'` via external `/theme-init.js` + `frame-ancestors 'none'`) |

## Flow

Reuses `AuthController` and `OAuthLinkController` (exist), `AuthService` (exists), `AuthGuard` (exists, check ordering unchanged), `UsersController` and `UsersService` (exist), `configureApp` in `api/src/app.setup.ts` (exists), `AuthContext` and `httpClient` (exist), `ConnectedAccountsModal` and `DeleteAccountModal` (exist), and `e2e-server.ts` (exists). Introduces `RefreshTokenService` (exported from `AuthModule` so `UsersModule` uses the same session primitives without circular dependencies) and `api/src/shared/http/cookies.ts` (multi-cookie `Set-Cookie` helper).

### A. Short-lived access token & session issuance (`RefreshTokenService`)

1. `ACCESS_TOKEN_TTL` defaults to `'15m'` (configurable via env for tests/ops; `AuthModule` registers `JwtModule` with `signOptions: { expiresIn: accessTokenTtl }`).
2. Access token payload becomes `{ sub: userId, tokenVersion, role, authTime }` where `authTime` is Unix epoch seconds of the primary interactive authentication (`Math.floor(authenticatedAt.getTime() / 1000)`).
3. `RefreshTokenService.issueSession({ userId, tokenVersion, role, authenticatedAt }, tx?)`:
   - Generates `rawToken = crypto.randomBytes(32).toString('base64url')` (256-bit opaque secret) and `tokenHash = sha256(rawToken).hex`.
   - Generates a new `familyId = crypto.randomUUID()`.
   - Computes `expiresAt = new Date(Math.min(now + REFRESH_TOKEN_TTL_SECONDS * 1000, authenticatedAt + REFRESH_SESSION_MAX_SECONDS * 1000))` (defaults: 7-day sliding TTL capped at 30-day absolute session lifetime from `authenticatedAt`).
   - Inserts a `RefreshToken` row `{ userId, familyId, tokenHash, authenticatedAt, expiresAt }`.
   - Signs a 15-minute access token with `{ sub: userId, tokenVersion, role, authTime }`.
   - Returns `{ accessToken, refreshToken: rawToken, refreshMaxAgeSeconds }`.
4. **All five public session-issuing routes** emit `{ accessToken }` in the JSON body **and** append `Set-Cookie: fincheck_refresh_token=<rawToken>; Max-Age=<remainingSeconds>; Path=/auth; HttpOnly; SameSite=Lax[; Secure]`:
   - `POST /auth/signin`
   - `POST /auth/verify-email`
   - `POST /auth/oauth/:provider/callback` (MUST preserve **both** `Set-Cookie` headers: clearing `fincheck_oauth_nonce` and setting `fincheck_refresh_token`)
   - `POST /auth/otp/verify`
   - `POST /auth/reactivate`
5. Cookie `Secure` attribute is added whenever `Boolean(req.secure) || process.env.NODE_ENV === 'production'`. All cookie writes use `setCookieHeader(res, cookieName, serialized)` in `api/src/shared/http/cookies.ts`, which reads any existing `Set-Cookie` array, replaces only entries matching `cookieName=`, and preserves all other cookies (fixing PR 1.1b's `res.setHeader` overwrite behavior).
6. `RefreshTokenService` runs a periodic unref'd cleanup timer (`OnModuleInit` / `OnModuleDestroy`, every 6 hours) deleting rows whose `expiresAt < now` or `revokedAt < now - 7d` (keeping recently-revoked rows for 7 days so delayed replays of stolen tokens still trigger reuse detection).

### B. Rotating `POST /auth/refresh`, reuse detection & CSRF defense

1. Route: `POST /auth/refresh` (`@SetPublic()`, `@HttpCode(200)`, `@Throttle({ default: { limit: 30, ttl: 60_000 } })`).
2. **CSRF guard runs first (before reading DB or touching tokens):**
   - Require `req.headers['x-fincheck-csrf'] === '1'`.
   - If `req.headers.origin` is present, verify `allowedOrigins.has(origin)` (using `parseAllowedOrigins(process.env.ALLOWED_ORIGINS)`).
   - Any failure logs `auth_csrf_rejected` (`route`, `reason`) and returns `403 { code: 'CSRF_CHECK_FAILED', message: 'Missing or invalid CSRF header.' }` **without** clearing cookies or rotating tokens.
3. Read `fincheck_refresh_token` from `req.headers.cookie`. If absent → clear cookie and return `401 'Invalid or expired refresh token.'`.
4. Compute `tokenHash = sha256(rawToken).hex` and execute one Prisma transaction:
   1. Lock the row:
      ```sql
      SELECT id, user_id, family_id, authenticated_at, expires_at, revoked_at, replaced_by_id, created_at
      FROM refresh_tokens
      WHERE token_hash = $1
      FOR UPDATE
      ```
   2. **Not found:** return `invalid` (log `refresh_token_rejected { reason: 'not_found' }`).
   3. **Reuse / revoked replay (`row.revoked_at !== null || row.replaced_by_id !== null`):**
      - Revoke any still-active rows in the same family:
        `UPDATE refresh_tokens SET revoked_at = now WHERE family_id = $familyId AND revoked_at IS NULL` (recording `revokedCount`).
      - If `row.replaced_by_id !== null` (previously rotated token replayed) **and** `revokedCount > 0` (family still had an active descendant):
        - Increment `users.token_version = token_version + 1` in the same transaction! This immediately kills the attacker's already-minted 15-minute access token while unaffected devices (other `familyId`s) transparently re-obtain a valid access token on their next silent refresh.
        - Log `refresh_token_reuse_detected { userId, familyId, revokedCount, tokenVersionBumped: true }` at `warn`.
      - Else if `row.replaced_by_id !== null` (repeated replay against an already-dead family):
        - Do not bump `tokenVersion` again (prevents DoS churn on unaffected devices).
        - Log `refresh_token_reuse_detected { userId, familyId, revokedCount: 0, tokenVersionBumped: false }` at `warn`.
      - Else (`revoked_at !== null && replaced_by_id === null`, e.g., replay of a signed-out or password-reset token):
        - Log `refresh_token_rejected { userId, familyId, reason: 'revoked' }`.
      - Return `401` and clear cookie.
   4. **Expired (`row.expires_at <= now` or `now >= row.authenticated_at + REFRESH_SESSION_MAX_SECONDS`):**
      - Mark `row.revoked_at = now`, log `refresh_token_rejected { userId, familyId, reason: 'expired' }`, return `401` and clear cookie.
   5. **Load `user`** (`id`, `tokenVersion`, `role`, `deletedAt`, `scheduledPurgeAt`, `passwordChangedAt`):
      - If `!user` → return `401` + clear cookie.
      - If `user.deletedAt !== null && (!user.scheduledPurgeAt || user.scheduledPurgeAt.getTime() <= now.getTime())` (purge expired) → revoke `familyId`, log `refresh_token_rejected { userId, familyId, reason: 'account_purged' }`, return `401` + clear cookie. (During the 30-day grace period `scheduledPurgeAt > now`, refresh is **permitted** so read-only users can reload the page and export data; `AuthGuard` still enforces read-only mode on API calls.)
      - If `user.passwordChangedAt && row.created_at.getTime() < user.passwordChangedAt.getTime()` → revoke `familyId`, return `401` + clear cookie.
   6. **Rotate (happy path):**
      - Compute next `expiresAt = min(now + REFRESH_TOKEN_TTL_SECONDS, row.authenticated_at + REFRESH_SESSION_MAX_SECONDS)`.
      - Create successor `RefreshToken` (`userId`, same `familyId`, new `tokenHash`, **same `authenticatedAt`**, new `expiresAt`).
      - Update presented row: `revokedAt = now`, `replacedById = successor.id`.
      - Commit transaction.
5. After commit, sign a new 15m access token with `{ sub: user.id, tokenVersion: user.tokenVersion, role: user.role, authTime: Math.floor(row.authenticated_at.getTime() / 1000) }`, set `Set-Cookie: fincheck_refresh_token=<newRawToken>; …`, log `refresh_token_rotated { userId, familyId }`, and return `200 { accessToken }`.
6. Every `401` outcome from `POST /auth/refresh` emits `Set-Cookie: fincheck_refresh_token=; Max-Age=0; Path=/auth; HttpOnly; SameSite=Lax[; Secure]`.

### C. `POST /auth/signout` & global session revocation paths

1. `POST /auth/signout` (`@SetPublic()`, `@HttpCode(204)`):
   - Enforces the same CSRF check (`X-Fincheck-CSRF: 1` + `Origin` allowlist check) → `403` on failure.
   - Reads `fincheck_refresh_token` cookie if present. Looks up by `tokenHash`; if found, revokes all unrevoked rows in that `familyId` (`revokedAt = now`). Never bumps `tokenVersion` (signing out on laptop does not evict phone).
   - Always emits the clear-cookie `Set-Cookie` header for `fincheck_refresh_token` and returns `204` (idempotent when cookie is absent or unknown).
   - Logs `session_signed_out { userId, familyId }` when a family was revoked.
2. `POST /auth/reset-password`:
   - Inside the existing transaction (alongside `tokenVersion: { increment: 1 }`, `passwordChangedAt: now`, `emailVerifiedAt`), executes `tx.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: now } })`.
   - Emits clear-cookie for `fincheck_refresh_token` on `200`.
3. `POST /users/me/delete/confirm` (`UsersService.confirmAccountDeletion`):
   - Inside the existing transaction (alongside `deletedAt`, `scheduledPurgeAt`, `tokenVersion: { increment: 1 }`), executes `tx.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: now } })`.
   - Emits clear-cookie for `fincheck_refresh_token` on `200`.

### D. `POST /users/me/password` hardening (`UsersService.setPassword`, M3)

1. Route `POST /users/me/password` adds `@Throttle({ default: { limit: 10, ttl: 60_000 } })` and passes `req` (`authTime`, `req.secure`) + `@Res({ passthrough: true }) res`.
2. `AuthGuard` attaches `request['authTime'] = typeof payload.authTime === 'number' ? payload.authTime : undefined` **after** its existing `tokenVersion` → `passwordChangedAt` → `deletedAt` checks (exact invariant from `AGENTS.md` preserved).
3. Per-user failed-`currentPassword` bucket (`MAX_PASSWORD_ATTEMPTS = 5` per 15 min per `userId`) returns `429 'Too many password change attempts. Try again later.'` when exhausted.
4. When `user.password === null` (first-time password setup on an OAuth-only account):
   - Require recent interactive authentication: `typeof authTime === 'number' && (Math.floor(Date.now() / 1000) - authTime) <= REAUTH_WINDOW_SECONDS` (default `900` = 15 minutes).
   - Otherwise log `password_set_reauth_required { userId }` and throw `403 { code: 'REAUTH_REQUIRED', message: 'Please sign in again before setting a password.' }`.
5. When `user.password !== null`:
   - Existing `currentPassword` required + `bcrypt.compare` + distinct-new-password checks remain; failed `currentPassword` increments the per-user attempt bucket.
6. On valid password change / creation, inside one transaction:
   - Update `user`: `password = hashedPassword`, `tokenVersion: { increment: 1 }`, `passwordChangedAt = now` (`emailVerifiedAt` is intentionally unchanged to preserve PR 1.1b Door 2).
   - Revoke **all** active `RefreshToken` rows for `userId` (`revokedAt = now`).
   - Create one fresh `RefreshToken` family (`authenticatedAt = now`) for the caller via `RefreshTokenService.issueSession`.
7. After commit, mint the fresh 15m `accessToken` (with the incremented `tokenVersion` and `iat >= Math.floor(passwordChangedAt / 1000)`), set `Set-Cookie: fincheck_refresh_token=<newRawToken>`, log `password_updated { userId, initial, sessionsRevokedCount }`, and return `200 { message, accessToken }`.

### E. Frontend in-memory token store, silent boot refresh, 401 retry & cross-tab signout

1. **In-memory store (`frontend/src/app/services/tokenStore.ts`):**
   - Holds `let accessToken: string | null = null` in module scope only; exports `getAccessToken()`, `setAccessToken(token)`, `clearAccessToken()`.
   - Remove `ACCESS_TOKEN` from `frontend/src/app/config/storageKeys.ts`. On `AuthProvider` mount, run a one-time `localStorage.removeItem('accessToken')` scrub so returning users upgrading from PR 1.1b have any legacy token erased from disk.
2. **Single-flight refresh coordinator (`frontend/src/app/services/httpClient.ts`):**
   - Exports `refreshAccessToken(): Promise<string>` using a module-level `inFlightRefresh: Promise<string> | null` lock so concurrent `401` responses (and React 18 StrictMode double-mount effects) collapse into **one** `POST /auth/refresh` call with `{ withCredentials: true, headers: { 'X-Fincheck-CSRF': '1' } }`.
   - Request interceptor attaches `Authorization: Bearer ${getAccessToken()}` when non-null.
   - Response error interceptor on `401`:
     - Skips retry if `config._retry === true`, if `getAccessToken() === null`, or if `config.url` matches a non-refreshable auth path (`/auth/signin`, `/auth/signup`, `/auth/verify-email`, `/auth/refresh`, `/auth/signout`, `/auth/otp/`, `/auth/oauth/` public login, `/auth/forgot-password`, `/auth/reset-password`, `/auth/reactivate`). Note: `/auth/oauth/:provider/link/*` IS authenticated and CAN retry on `401`.
     - Otherwise sets `config._retry = true`, awaits `refreshAccessToken()`, updates `Authorization` header with the new token, and replays `httpClient(config)`.
     - If `refreshAccessToken()` fails, clears memory token and invokes `unauthorizedHandler?.()` once.
3. **Credentialed auth calls (`withCredentials: true`):**
   - Added to: `signin`, `verifyEmail`, `verifyEmailOtp`, `refresh` (+ `X-Fincheck-CSRF: 1`), `signout` (+ `X-Fincheck-CSRF: 1`), `resetPassword`, `usersService.setPassword`, `usersService.confirmDeletion`, alongside the existing four OAuth calls (`startOAuth`, `completeOAuth`, `startOAuthLink`, `completeOAuthLink`).
   - Non-cookie endpoints (`signup`, `forgotPassword`, `requestEmailOtp`, `getProviders`, transactions, bank accounts, categories, chat, `users/me`) remain without `withCredentials`.
4. **`AuthProvider` lifecycle (`frontend/src/app/context/AuthContext.tsx`):**
   - Tracks `bootstrapping: boolean` (starts `true` if `getAccessToken() === null`, `false` if already populated). While `bootstrapping` is `true`, renders `<LaunchScreen isLoading />` and holds off mounting `{children}` so routes like `/oauth/callback/:provider/link` and `/` receive a restored access token before firing protected requests.
   - Boot `useEffect`: calls `refreshAccessToken()`. On success → `setAccessToken(token)`, `setSignedIn(true)`. On failure → silently leaves `signedIn = false` (no "Session expired!" toast on cold unauthenticated visit). Always sets `bootstrapping = false`.
   - `signIn(accessToken)` stores token in memory (`setAccessToken(accessToken)`) and sets `signedIn = true`.
   - `signOut()` clears in-memory token immediately, awaits `authService.signout().catch(() => {})` so the server revokes the family and clears the cookie before navigation, then clears `queryClient`, sets `signedIn = false`, and broadcasts `{ type: 'signed_out' }` over `BroadcastChannel('fincheck:auth')` (guarded with `typeof BroadcastChannel !== 'undefined'`).
   - `clearLocalSession()` (used by `unauthorizedHandler`, `users/me` error, and incoming `BroadcastChannel` `'signed_out'` messages) clears memory token, clears `queryClient`, and sets `signedIn = false` without re-posting `/auth/signout`.
5. **`ConnectedAccountsModal.tsx`:**
   - Calls `signIn(data.accessToken)` inside `passwordMutation.onSuccess` **before** `queryClient.invalidateQueries({ queryKey: ['users', 'connections'] })` so the immediate refetch uses the fresh `accessToken` carrying the incremented `tokenVersion`.

### F. Content Security Policy (API `helmet` + Frontend `/theme-init.js` & Vite CSP)

1. **API CSP (`api/src/app.setup.ts`):**
   - Keep `helmet({ contentSecurityPolicy: false })` globally so all non-CSP headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, suppressed `X-Powered-By`, etc.) stay identical to PR 1.1.
   - Apply path-aware `helmet.contentSecurityPolicy(...)` middleware:
     - **Swagger UI routes** (`/docs`, `/docs/*`, when `ENABLE_SWAGGER !== 'false'`):
       `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'` (with `upgradeInsecureRequests: null` so local HTTP `/docs` never breaks).
     - **All other API routes** (JSON endpoints, `/health`, `/ready`, `/docs-json`, `/auth/*`, `/users/*`, `/transactions/*`, etc.):
       `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` (with `useDefaults: false`).
2. **Frontend CSP (`frontend/public/theme-init.js`, `frontend/index.html`, `frontend/csp.ts`, `frontend/vite.config.ts`):**
   - Move the synchronous 12-line dark-mode IIFE out of inline `<script>` in `frontend/index.html` into `frontend/public/theme-init.js` and reference `<script src="/theme-init.js"></script>` in `<head>`. Zero FOUC, zero inline `<script>`, zero brittle SHA-256 hashes.
   - Export pure builder `buildFrontendCsp({ isDev, apiUrl, forMeta })` from `frontend/csp.ts`:
     - **Production directives (build `<meta>` + `vite preview` HTTP header):**
       - `default-src 'self'`
       - `script-src 'self'` (no `'unsafe-inline'`, no `'unsafe-eval'`)
       - `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com` (required by Radix UI / `react-hot-toast` goober / Swiper inline styles and Google Fonts CSS)
       - `font-src 'self' https://fonts.gstatic.com`
       - `img-src 'self' data: blob:`
       - `connect-src 'self' <apiOrigin>` (parsed from `VITE_API_URL` when absolute)
       - `object-src 'none'`
       - `base-uri 'self'`
       - `form-action 'self'`
       - `frame-ancestors 'none'` (HTTP header only; omitted when `forMeta: true` because browsers ignore `frame-ancestors` in `<meta>` and log a console warning)
     - **Dev directives (`vite` dev server HTTP header only):**
       - Same directives, except `script-src 'self' 'unsafe-inline'` (required by `@vitejs/plugin-react-swc` React Refresh preamble) and `ws:`/`wss:` added to `connect-src` for Vite HMR.
   - `frontend/vite.config.ts` configures:
     - `server.headers['Content-Security-Policy'] = buildFrontendCsp({ isDev: true, apiUrl, forMeta: false })`
     - `preview.headers['Content-Security-Policy'] = buildFrontendCsp({ isDev: false, apiUrl, forMeta: false })`
     - Small Vite `transformIndexHtml` plugin (`apply: 'build'`) injecting `<meta http-equiv="Content-Security-Policy" content="...">` into `dist/index.html` using `forMeta: true`.
     - Note: OAuth redirects use top-level `window.location.assign(...)`, which is unaffected by `connect-src` or `form-action`.

## Impact

| Front | What changes |
| --- | --- |
| Stored data | New table `refresh_tokens` (`RefreshToken` model): `id`, `user_id` (FK cascade), `family_id`, `token_hash` (unique), `authenticated_at`, `expires_at`, `revoked_at`, `replaced_by_id` (unique self-FK `onDelete: SetNull`), `created_at`; indexes on `(user_id, revoked_at)`, `(family_id)`, `(expires_at)`. Migration `20261231000000_add_refresh_tokens`. |
| Backend auth | New `RefreshTokenService` (exported from `AuthModule`) + `api/src/shared/http/cookies.ts`. `JwtModule` default TTL `'1d'` → `ACCESS_TOKEN_TTL` (`'15m'`). Access token adds `authTime`. `AuthGuard` exposes `request['authTime']` (ordering unchanged). New `POST /auth/refresh` and `POST /auth/signout` with CSRF check (`X-Fincheck-CSRF: 1` + `Origin`). Five login routes emit refresh cookie (`signin`, `verifyEmail`, `completeOAuth`, `verifyEmailOtp`, `reactivateAccount`). `resetPassword` revokes all user refresh tokens + clears cookie. `completeOAuth` preserves both `Set-Cookie` headers. |
| Backend users | `UsersService.setPassword` increments `tokenVersion`, sets `passwordChangedAt`, revokes all active `RefreshToken` rows, requires `authTime` within `REAUTH_WINDOW_SECONDS` (`900s`) when `password === null`, rate-limits failed `currentPassword` checks (5/15m per user + `@Throttle` 10/60s), issues fresh session + cookie, and returns `{ message, accessToken }`. `UsersService.confirmAccountDeletion` revokes all active `RefreshToken` rows + clears cookie. |
| Backend edge / CSP | `api/src/app.setup.ts` adds explicit path-scoped `helmet.contentSecurityPolicy` (strict `default-src 'none'` on API routes; Swagger-compatible policy on `/docs*`). |
| Frontend auth & HTTP | New `tokenStore.ts` (in-memory only). `storageKeys.ts` removes `ACCESS_TOKEN`. `httpClient.ts` reads in-memory token, adds single-flight `refreshAccessToken()` + `401` retry interceptor. `AuthContext.tsx` adds silent boot refresh, one-time legacy `localStorage.removeItem('accessToken')` scrub, server-backed `signOut()`, and `BroadcastChannel('fincheck:auth')` cross-tab logout sync. `authService` adds `refresh` and `signout` + `withCredentials: true` on session routes. `usersService.setPassword` returns `{ message, accessToken }` with `withCredentials: true`; `ConnectedAccountsModal` calls `signIn(accessToken)` before query invalidation. |
| Frontend CSP & assets | Inline theme `<script>` extracted from `frontend/index.html` to `frontend/public/theme-init.js`. New `frontend/csp.ts` + Vite `server.headers`, `preview.headers`, and build-time `<meta>` CSP injection in `frontend/vite.config.ts`. |
| Tests | New API specs: `api/src/modules/auth/refresh-token-rotation.spec.ts` (rotation, reuse detection, concurrency, signout, CSRF, purge/grace period, cookie attributes, OAuth dual-cookie), `api/src/modules/users/set-password-hardening.spec.ts` (`tokenVersion`, refresh revocation, `REAUTH_REQUIRED`, rate limit), extended `api/src/modules/health/hardening.spec.ts` (API vs `/docs` CSP). Existing `api/src/modules/auth/oauth-linking.spec.ts` updated at line 445 to use the fresh `accessToken` returned by `POST /users/me/password` (proving old token is now `401`). New frontend specs: `frontend/src/app/services/httpClient.refresh.test.ts`, `frontend/src/app/config/csp.test.ts`. Existing frontend tests (`Dashboard.test.tsx`, `DeleteAccountModal.test.tsx`, `PasswordRecovery.test.tsx`, `SocialOtpAuth.test.tsx`, `EmailVerificationStep.test.tsx`, `OAuthCallback.test.tsx`, `ConnectedAccountsModal.test.tsx`) migrated from `localStorage.accessToken` to `setAccessToken` / mocked `/auth/refresh` & `/auth/signout` (and `OAuthCallback.test.tsx` updated for `signin` `withCredentials: true`). E2E `auth-lifecycle.spec.ts` T5 updated to assert `localStorage.accessToken === null`, plus new T17 (reload persistence + signout revocation) and T18 (refresh token reuse detection + production CSP zero-violation check). |
| E2E harness | `api/src/e2e/e2e-server.ts` deletes `refreshToken` rows in `/__e2e/reset`. |
| Docs | New `docs/adr/0006-refresh-token-rotation-and-csp.md`; `AGENTS.md` updated with PR 1.2 session/CSRF/CSP invariants; `api/.env.example` documents `ACCESS_TOKEN_TTL`, `REFRESH_TOKEN_TTL_SECONDS`, `REFRESH_SESSION_MAX_SECONDS`, `REAUTH_WINDOW_SECONDS`; `docs/security/2026-12-28-baseline-audit.md` marks `L3`, `M3`, `L1` remediated. |
| Unchanged on purpose | `AuthGuard` check order (`tokenVersion` → `passwordChangedAt` → `deletedAt`), OAuth no-auto-link & `xms_edov` & nonce cookie rules (PR 1.1b), anti-lockout unlink transaction (L5 stays in PR 1.4), audit log persistence (`audit_logs` stays in PR 1.3), SMTP mailer (PR 1.5). |

## Relations

```mermaid
erDiagram
    User ||--o{ RefreshToken : "owns 0..N session tokens across families"
    RefreshToken ||--o| RefreshToken : "replacedBy (single-use rotation chain)"
    User {
        uuid id PK
        int tokenVersion "bumped on password change, reset, deletion, reuse"
        datetime passwordChangedAt "nullable"
        datetime deletedAt "nullable"
        datetime scheduledPurgeAt "nullable"
    }
    RefreshToken {
        uuid id PK
        uuid userId FK
        uuid familyId "shared by all rotations of one login"
        string tokenHash UK "sha256 hex of 256-bit opaque token"
        datetime authenticatedAt "primary login time, preserved across rotations"
        datetime expiresAt "min(now+7d, authenticatedAt+30d)"
        datetime revokedAt "nullable"
        uuid replacedById UK "nullable self-FK to successor"
        datetime createdAt
    }
```

One-way constraints:

- Every `RefreshToken` belongs to exactly one `User` (`onDelete: Cascade`) and one immutable `familyId`.
- `tokenHash` is globally unique (`@unique`); raw refresh tokens are never persisted.
- `replacedById` is `@unique` (each token can produce at most one successor; chains are strictly linear, never branching).
- `authenticatedAt` is immutable within a `familyId` across all rotations.

## State machine (`RefreshToken` lifecycle)

```mermaid
stateDiagram-v2
    [*] --> Active: login / verifyEmail / OAuth / OTP / reactivate / setPassword
    Active --> Rotated: POST /auth/refresh (valid, under FOR UPDATE) → creates Active successor in same familyId
    Active --> Revoked: POST /auth/signout (revokes familyId)
    Active --> Revoked: setPassword / resetPassword / confirmAccountDeletion (revokes all user families)
    Active --> Expired: expiresAt <= now OR authenticatedAt + 30d <= now (marked revokedAt on use)
    Rotated --> ReuseDetected: POST /auth/refresh replays rotated token → revokes all Active rows in familyId + increments User.tokenVersion
    Revoked --> Rejected: POST /auth/refresh replays revoked token → 401 + clear cookie
    Expired --> Rejected: POST /auth/refresh → 401 + clear cookie
    ReuseDetected --> [*]
    Rejected --> [*]
```

## Surface

| Route | In | Out | Status |
| --- | --- | --- | --- |
| `POST /auth/signin` | `{ email, password }` | `{ accessToken }` + `Set-Cookie fincheck_refresh_token` | `200`, `401`, `403 EMAIL_NOT_VERIFIED`, `403 ACCOUNT_PENDING_DELETION`, `429` |
| `POST /auth/verify-email` | `{ email, code, password }` | `{ accessToken }` + `Set-Cookie fincheck_refresh_token` | `200`, `400`, `403`, `429` |
| `POST /auth/oauth/:provider/callback` | `{ code, state, redirectUri }` + `Cookie fincheck_oauth_nonce` | `{ accessToken }` + clear `fincheck_oauth_nonce` + `Set-Cookie fincheck_refresh_token` | `200`, `400`, `409 OAUTH_ACCOUNT_EXISTS`, `503` |
| `POST /auth/otp/verify` | `{ email, code }` | `{ accessToken }` + `Set-Cookie fincheck_refresh_token` | `200`, `400`, `403`, `429` |
| `POST /auth/reactivate` | `{ email, code }` | `{ accessToken }` + `Set-Cookie fincheck_refresh_token` | `200`, `400`, `429` |
| `POST /auth/refresh` (new, public) | `Cookie fincheck_refresh_token` + `X-Fincheck-CSRF: 1` | `{ accessToken }` + rotated `Set-Cookie fincheck_refresh_token` (or clear cookie on `401`) | `200`, `401`, `403 CSRF_CHECK_FAILED`, `429` |
| `POST /auth/signout` (new, public) | optional `Cookie fincheck_refresh_token` + `X-Fincheck-CSRF: 1` | empty body + clear `fincheck_refresh_token` | `204`, `403 CSRF_CHECK_FAILED`, `429` |
| `POST /auth/reset-password` | unchanged | unchanged + clear `fincheck_refresh_token`; revokes all user families | `200`, `400`, `429` |
| `POST /users/me/password` | Bearer + `{ password, currentPassword? }` | `{ message, accessToken }` + `Set-Cookie fincheck_refresh_token`; revokes all prior families + bumps `tokenVersion` | `200`, `400`, `401`, `403 REAUTH_REQUIRED`, `403 ACCOUNT_PENDING_DELETION`, `429` |
| `POST /users/me/delete/confirm` | Bearer + `{ code, confirmation }` | unchanged + clear `fincheck_refresh_token`; revokes all user families | `200`, `400`, `401`, `403` |

Error bodies preserve Nest's shape `{ statusCode, message, error }` and add machine-readable `code` (`CSRF_CHECK_FAILED`, `REAUTH_REQUIRED`) matching `EMAIL_NOT_VERIFIED`, `OAUTH_ACCOUNT_EXISTS`, and `ACCOUNT_PENDING_DELETION`.

## Landing

| One-way door | Literal shape | Alternative rejected |
| --- | --- | --- |
| 1. `refresh_tokens` schema & opaque token format | Table `refresh_tokens` with `id`, `user_id`, `family_id`, `token_hash` (unique SHA-256 hex of 32-byte `base64url` random secret), `authenticated_at`, `expires_at`, `revoked_at`, `replaced_by_id` (unique self-FK), `created_at`. Access token TTL `15m` with `authTime` claim. | Signed JWT refresh tokens: cannot be individually revoked without a DB blocklist anyway, add JWT parsing surface to cookies, and bloat cookie size. Storing raw tokens or bcrypt-hashing refresh tokens: raw tokens leak on DB compromise; bcrypt prevents O(1) indexed lookup. |
| 2. Refresh cookie name, path & multi-cookie helper | Cookie `fincheck_refresh_token`, `HttpOnly`, `SameSite=Lax`, `Path=/auth`, `Max-Age=<remainingSeconds>`, `Secure` when `req.secure \|\| NODE_ENV === 'production'`. Shared `setCookieHeader(res, name, header)` helper preserves sibling `Set-Cookie` headers (so OAuth callback both clears `fincheck_oauth_nonce` and sets `fincheck_refresh_token`). **Same-site deployment requirement** (shared with PR 1.1b). | `Path=/auth/refresh`: browser would not send the cookie to `POST /auth/signout`, forcing either non-standard `/auth/refresh/signout` or revoking all devices on signout. `Path=/`: sends refresh cookie on every API call, increasing blast radius. `SameSite=Strict`: breaks top-level OAuth/email redirects returning to the app on some browsers. `cookie-parser` dependency: unnecessary when `readCookie` + `setCookieHeader` is ~30 lines with zero new transitive surface. |
| 3. Strict single-use rotation, reuse detection & session ceiling | `POST /auth/refresh` locks the token row with `SELECT … FOR UPDATE`. Any replay of a rotated token (`replaced_by_id IS NOT NULL`) revokes all active rows in `family_id` and, when `revokedCount > 0`, increments `users.token_version` in the same transaction. Sliding TTL `7d` capped at `30d` absolute lifetime from `authenticated_at`. | Replay grace window (e.g. 5–10s allowing a rotated token to succeed twice): lets an attacker race a stolen token undetected and weakens reuse detection. Revoking ALL families on reuse instead of `family_id` + `tokenVersion`: unnecessarily logs out unrelated devices when `tokenVersion` bump already kills the attacker's 15m access token immediately and unaffected families silently refresh. Unbounded sliding TTL: allows immortal sessions. |
| 4. CSRF defense on cookie-authenticated routes | `POST /auth/refresh` and `POST /auth/signout` require `X-Fincheck-CSRF: 1` and validate `Origin` against `ALLOWED_ORIGINS` whenever `Origin` is present, before touching DB state. | Relying on `SameSite=Lax` alone: does not protect against a compromised same-site sibling subdomain firing a simple `POST` (logout CSRF or burning a refresh token). Double-submit CSRF cookie: adds a second cookie and cross-tab sync complexity with no security gain over a CORS-preflighted custom header + strict `ALLOWED_ORIGINS`. |
| 5. `setPassword` session revocation & recent-auth gate | `POST /users/me/password` increments `tokenVersion`, sets `passwordChangedAt`, revokes all active `RefreshToken` rows, issues a fresh session (`{ message, accessToken }` + cookie) for the caller, rate-limits attempts (`@Throttle` + 5/15m per-user failure bucket), and requires `authTime <= 15m` (`403 REAUTH_REQUIRED`) when `password === null`. | Keeping existing access tokens valid after password change: leaves M3 unfixed. Requiring an emailed 6-digit code for initial password setup: adds a new UI flow and breaks existing T7 / `ConnectedAccountsModal` UX; 15m `authTime` blocks stale-session abuse while keeping post-login setup frictionless (an email-code step-up can be added later if needed). Signing out the caller themselves on password change: poor UX compared to rotating to a fresh session for the caller while evicting all other sessions. |
| 6. Split CSP & external `/theme-init.js` | API: `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` globally, with a Swagger-scoped policy on `/docs*` (`script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:`). Frontend: move inline theme bootstrap to `frontend/public/theme-init.js`; production build enforces `script-src 'self'` (via `<meta>` + `vite preview` header); dev server allows `'unsafe-inline'` only in `development` for React Refresh HMR. | Keeping inline `<script>` with a `'sha256-…'` CSP hash: fragile against whitespace/formatter changes and Vite HTML transforms. Enabling `'unsafe-inline'` in production `script-src`: defeats the core XSS mitigation of CSP. Applying one single Helmet CSP to both API and `/docs`: either weakens all JSON routes with `'unsafe-inline'` styles or breaks Swagger UI. |

- Everything else (toast copy, cleanup timer interval, log field formatting) is reversible.

## Migration & rollout

1. Apply Prisma migration `npx prisma migrate deploy` (`refresh_tokens` table + indexes; additive only, zero downtime, no existing rows mutated).
2. Deploy API and Frontend together (or API first, since login routes still return `{ accessToken }` in JSON alongside the new `Set-Cookie` header, keeping backward compatibility during a rolling deploy).
3. Effect on existing users:
   - Returning users with a legacy `localStorage.accessToken` from PR 1.1b have that key scrubbed on boot (`localStorage.removeItem('accessToken')`), attempt silent `POST /auth/refresh` (no cookie yet → `401`), and sign in once cleanly to establish an `HttpOnly` refresh cookie session.
4. Deployment topology:
   - Frontend and API remain **same-site** (same registrable domain; ports do not affect `SameSite`). Local dev (`localhost:5173` ↔ `localhost:5000`) and E2E (`127.0.0.1:4173` ↔ `127.0.0.1:5055`) satisfy this.
   - Production reverse proxy / CDN serving the SPA should mirror the `buildFrontendCsp({ isDev: false, apiUrl, forMeta: false })` HTTP header (including `frame-ancestors 'none'`).

Rollback: frontend and API can be reverted cleanly (the `refresh_tokens` table is additive and ignored by older code). Dropping `refresh_tokens` requires a follow-up migration. Returning access tokens to `localStorage` or disabling CSP is a security regression and requires a new ADR.

## Out of scope

- Persistent `audit_logs` table for refresh/reuse/password events → **PR 1.3** (this PR emits structured JSON logs only).
- Shared Redis store for `@nestjs/throttler` and per-user rate-limit buckets → deferred to Wave 3 / Redis introduction.
- Active-sessions management UI ("Sign out of other devices" list with device/IP/User-Agent metadata) → future enhancement.
- L5 parallel OAuth unlink row-lock race → **PR 1.4**.
- L2/L4/M5 SMTP mailer hardening → **PR 1.5**.
- Email-OTP step-up flow inside `ConnectedAccountsModal` when `REAUTH_REQUIRED` fires (user simply signs out and signs back in; step-up modal can be added later).

## Assumptions

- Frontend and API are deployed same-site with `ALLOWED_ORIGINS` configured to exact frontend origin(s) and `TRUST_PROXY` set behind TLS termination (established in PR 1.1 and PR 1.1b).
- `RefreshTokenService` runs inside a single PostgreSQL database where `SELECT … FOR UPDATE` serializes concurrent refreshes of the same token across API replicas.
- **Multi-tab simultaneous refresh edge case (conscious tradeoff):** within a single tab, `httpClient`'s single-flight `refreshAccessToken()` prevents duplicate refreshes; across two tabs refreshing at the exact same millisecond after an access token expires, strict 0ms single-use rotation treats the second tab's stale cookie as reuse and forces a clean re-login. We deliberately prefer strict 0ms single-use over a replay grace window because a grace window lets an attacker race a stolen refresh token undetected (recorded in ADR-0006).
- **Open-1 (non-blocking):** verify in a live browser (`vite preview` + API) that Swagger UI `/docs` and all Fincheck SPA flows (Dashboard, Radix modals/dropdowns, `react-hot-toast`, Swiper accounts slider, Google Fonts, OAuth redirect) produce zero `securitypolicyviolation` console errors under the production CSP (covered by C19).

## Observable

| Event | Fields | Redacted |
| --- | --- | --- |
| `session_issued` | `userId`, `familyId`, `via` (`signin` \| `verify_email` \| `oauth` \| `otp` \| `reactivate` \| `set_password`) | `accessToken`, raw refresh token, `tokenHash` |
| `refresh_token_rotated` | `userId`, `familyId` | old/new raw tokens, `tokenHash`, `accessToken` |
| `refresh_token_reuse_detected` | `userId`, `familyId`, `revokedCount`, `tokenVersionBumped` | raw token, `tokenHash`, cookie header |
| `refresh_token_rejected` | `reason` (`missing` \| `not_found` \| `revoked` \| `expired` \| `account_purged` \| `password_changed`), optional `userId`, `familyId` | raw token, `tokenHash`, cookie header |
| `auth_csrf_rejected` | `route`, `reason` (`missing_header` \| `disallowed_origin`) | cookie header, raw token |
| `session_signed_out` | `userId`, `familyId` | raw token, `tokenHash` |
| `password_updated` | `userId`, `initial`, `sessionsRevokedCount` | passwords, `accessToken`, raw refresh token |
| `password_set_reauth_required` | `userId` | `accessToken` |

## Sources

- Code read for this plan: `AGENTS.md`, `docs/roadmap.md`, `docs/security/2026-12-28-baseline-audit.md`, `docs/adr/0005-api-edge-hardening-openapi-and-healthchecks.md`, `.specs/features/oauth-identity-signup-hardening/{plan.md,checks.md}`, `api/prisma/schema.prisma`, `api/src/app.setup.ts`, `api/src/app.module.ts`, `api/src/modules/auth/{auth.module.ts, auth.controller.ts, auth.service.ts, auth.guard.ts, oauth-linking.spec.ts}`, `api/src/modules/users/{users.module.ts, users.controller.ts, users.service.ts, dto/set-password.dto.ts}`, `api/src/modules/health/hardening.spec.ts`, `api/src/e2e/e2e-server.ts`, `frontend/{index.html, vite.config.ts, playwright.config.ts}`, `frontend/src/app/{config/storageKeys.ts, context/AuthContext.tsx, services/httpClient.ts, services/authService/*, services/usersService/*}`, `frontend/src/router/{index.tsx, AuthGuard.tsx}`, `frontend/src/view/{components/ConnectedAccountsModal.tsx, components/DeleteAccountModal.tsx, components/UserMenu.tsx, pages/OAuthCallback/index.tsx, pages/Dashboard/components/ExpenseChat/index.tsx}`, `frontend/e2e/auth-lifecycle.spec.ts`.
- Standards: RFC 6265 (HTTP State Management Mechanism), RFC 9700 §4.14 (Refresh Token Rotation & Reuse Detection), OWASP Cross-Site Request Forgery Prevention Cheat Sheet, OWASP Content Security Policy Cheat Sheet, Helmet v8 documentation.

## Criteria

### S1: `RefreshToken` schema, 15m access token TTL & multi-cookie session issuance (P1)

All primary login paths issue a 15-minute access token (carrying `authTime`) and an opaque SHA-256-hashed refresh token in an `HttpOnly; SameSite=Lax; Path=/auth` cookie.

**Acceptance Criteria**

1. **AC 1:** WHEN Prisma migrations are applied to an empty schema, THE DATABASE SHALL contain `refresh_tokens` with unique `token_hash`, unique self-referencing `replaced_by_id`, cascade-delete FK to `users`, and indexes on `(user_id, revoked_at)`, `(family_id)`, and `(expires_at)`, with zero Prisma drift.
2. **AC 2:** WHEN a user authenticates via `POST /auth/signin`, `POST /auth/verify-email`, `POST /auth/oauth/:provider/callback`, `POST /auth/otp/verify`, or `POST /auth/reactivate`, THE SYSTEM SHALL return a JWT whose `exp - iat` equals `900` seconds (15m default) and includes `authTime`, persist a `RefreshToken` row storing only `sha256(rawToken)` (never the raw token), and set `fincheck_refresh_token` with `HttpOnly`, `SameSite=Lax`, `Path=/auth`, `Max-Age`, and `Secure` when `req.secure` or `NODE_ENV=production`.
3. **AC 3:** WHEN `POST /auth/oauth/:provider/callback` succeeds, THE RESPONSE SHALL emit both `Set-Cookie` headers without overwriting either: one clearing `fincheck_oauth_nonce` (`Max-Age=0`) and one setting `fincheck_refresh_token`.

### S2: Rotating `POST /auth/refresh`, reuse detection, CSRF defense & `POST /auth/signout` (P1)

Refresh tokens are strictly single-use under concurrency, replays trigger immediate family revocation + `tokenVersion` bump, CSRF is blocked before DB access, and signout revokes the family server-side.

**Acceptance Criteria**

4. **AC 4:** WHEN `POST /auth/refresh` receives a valid `fincheck_refresh_token` cookie and `X-Fincheck-CSRF: 1` from an allowed origin (or absent `Origin`), THE SYSTEM SHALL lock the token row (`FOR UPDATE`), create a successor `RefreshToken` in the same `familyId` preserving `authenticatedAt`, mark the old row `revokedAt` and `replacedById = successor.id`, issue a new 15m access token with the same `authTime`, and set the rotated cookie.
5. **AC 5:** IF a previously rotated refresh token (`replacedById !== null`) is replayed to `POST /auth/refresh`, THEN THE SYSTEM SHALL revoke all remaining active rows in that `familyId`, increment `users.token_version` (when active rows were revoked so attacker-minted 15m access tokens fail `AuthGuard` immediately with `401`), log `refresh_token_reuse_detected`, return `401`, and clear `fincheck_refresh_token`. Other unrelated `familyId`s for the same user SHALL remain unrevoked and recover on their next `POST /auth/refresh`.
6. **AC 6:** WHEN two concurrent `POST /auth/refresh` requests present the same valid refresh token, THE SYSTEM SHALL allow exactly one to succeed (`200`), and the second SHALL see the rotated row, revoke the family, bump `tokenVersion`, and return `401` with cookie cleared.
7. **AC 7:** IF `POST /auth/refresh` receives a missing, unknown, expired, past-30d-absolute-ceiling, revoked, or purge-expired-account token, THEN THE SYSTEM SHALL return `401` and clear `fincheck_refresh_token`. WHILE a user is inside the 30-day deletion grace period (`deletedAt !== null && scheduledPurgeAt > now`), `POST /auth/refresh` SHALL succeed (`200`) while `AuthGuard` continues enforcing read-only mode.
8. **AC 8:** IF `POST /auth/refresh` or `POST /auth/signout` lacks `X-Fincheck-CSRF: 1` or carries a disallowed `Origin`, THEN THE SYSTEM SHALL return `403 { code: 'CSRF_CHECK_FAILED' }` without modifying any `RefreshToken` row or revoking any family.
9. **AC 9:** WHEN `POST /auth/signout` receives `X-Fincheck-CSRF: 1`, THE SYSTEM SHALL revoke all unrevoked rows in the presented cookie's `familyId` (without revoking other families or bumping `tokenVersion`), clear `fincheck_refresh_token`, and return `204` even when the access token is expired or no cookie is present.

### S3: `setPassword` (`M3`), `resetPassword` & `confirmAccountDeletion` session revocation (P1)

Password changes, password resets, and account deletion revoke all existing refresh token families, and `setPassword` enforces recent interactive authentication for initial password setup.

**Acceptance Criteria**

10. **AC 10:** WHEN `POST /users/me/password` succeeds (initial password or password change), THE SYSTEM SHALL atomically increment `tokenVersion`, set `passwordChangedAt`, revoke all prior active `RefreshToken` rows for the user, create one fresh `RefreshToken` family for the caller, set `fincheck_refresh_token`, and return `200 { message, accessToken }`. Any previously issued access token SHALL immediately fail with `401`, and any previously issued refresh token SHALL fail `POST /auth/refresh` with `401`.
11. **AC 11:** IF an OAuth-only user (`password === null`) calls `POST /users/me/password` with an access token whose `authTime` is missing or older than `REAUTH_WINDOW_SECONDS` (default `900s`), THEN THE SYSTEM SHALL reject with `403 { code: 'REAUTH_REQUIRED' }` without modifying `password` or sessions. WHEN `authTime` is within the window, THE SYSTEM SHALL allow setting the initial password.
12. **AC 12:** WHEN a user submits wrong `currentPassword` values to `POST /users/me/password`, THE SYSTEM SHALL enforce per-user rate limiting (5 failures per 15m → `429`) in addition to HTTP `@Throttle` (10/60s).
13. **AC 13:** WHEN `POST /auth/reset-password` or `POST /users/me/delete/confirm` succeeds, THE SYSTEM SHALL revoke all active `RefreshToken` rows for that user in the same transaction and clear `fincheck_refresh_token`. `AuthGuard` SHALL continue checking `tokenVersion` and `passwordChangedAt` before `deletedAt`.

### S4: Content Security Policy on API & Frontend (P1)

Both the API and the React frontend enforce tight, tested CSP headers/meta without breaking Swagger UI `/docs`, OAuth redirects, or theme initialization.

**Acceptance Criteria**

14. **AC 14:** WHEN any non-`/docs` API endpoint responds, THE API SHALL emit `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` alongside existing Helmet headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, no `X-Powered-By`).
15. **AC 15:** WHEN `/docs` or `/docs/*` responds while `ENABLE_SWAGGER !== 'false'`, THE API SHALL emit the Swagger-scoped CSP (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; …; frame-ancestors 'none'`) without `upgrade-insecure-requests`, and `/docs` SHALL render cleanly with `200`.
16. **AC 16:** THE FRONTEND SHALL contain no inline `<script>` tag in `frontend/index.html` (theme initialization loads via `/theme-init.js`). The production build (`dist/index.html`) SHALL include a `<meta http-equiv="Content-Security-Policy">` with `script-src 'self'` (no `'unsafe-inline'`, no `'unsafe-eval'`, no `frame-ancestors` in `<meta>`), and `vite preview` SHALL serve the full HTTP `Content-Security-Policy` header including `frame-ancestors 'none'`.

### S5: Frontend in-memory token store, silent boot refresh, 401 single-flight retry & cross-tab signout (P1)

The SPA never writes access tokens to Web Storage, restores sessions silently across reloads (including OAuth link callbacks), coalesces concurrent 401 refreshes, and propagates signout across tabs.

**Acceptance Criteria**

17. **AC 17:** THE FRONTEND SHALL store access tokens exclusively in memory (`tokenStore.ts`), remove `ACCESS_TOKEN` from `storageKeys.ts`, and scrub any legacy `localStorage.accessToken` key on `AuthProvider` mount. Neither `localStorage` nor `sessionStorage` SHALL ever hold an access token after login, refresh, or password update.
18. **AC 18:** WHEN `AuthProvider` mounts with no in-memory access token, THE FRONTEND SHALL display `LaunchScreen`, execute a single `POST /auth/refresh` (including under React 18 StrictMode), restore `signedIn` on `200`, or render public routes without an error toast on `401`.
19. **AC 19:** WHEN multiple parallel authenticated requests receive `401`, THE `httpClient` INTERCEPTOR SHALL issue exactly **one** `POST /auth/refresh` (single-flight), update the in-memory token, and replay every queued request once with the new Bearer token. IF the refresh fails, THE FRONTEND SHALL clear local session state and redirect to `/login` once.
20. **AC 20:** WHEN a user clicks **Sign out**, THE FRONTEND SHALL call `POST /auth/signout` (`withCredentials: true`, `X-Fincheck-CSRF: 1`), clear local state and query cache, and broadcast `signed_out` via `BroadcastChannel('fincheck:auth')` so other open tabs sign out immediately. WHEN `ConnectedAccountsModal` completes `setPassword`, IT SHALL call `signIn(accessToken)` before invalidating queries.

### S6: E2E verification, PR demo video & ADR-0006 (P2)

End-to-end Playwright coverage proves real browser cookie rotation, reload persistence, signout revocation, reuse-detection eviction, and zero CSP violations, backed by ADR-0006 and updated docs.

**Acceptance Criteria**

21. **AC 21 (E2E):** WHEN a user signs in and reloads the page, THE BROWSER SHALL stay signed in via the `HttpOnly` refresh cookie with `localStorage.accessToken === null`. WHEN the user clicks **Sign out** and reloads, THE BROWSER SHALL stay on `/login` and the old refresh cookie SHALL fail `POST /auth/refresh` with `401`.
22. **AC 22 (E2E):** WHEN a previously rotated refresh cookie is replayed against `POST /auth/refresh` while the legitimate browser holds the rotated session, THE SYSTEM SHALL revoke the family, bump `tokenVersion`, and evict the active browser session to `/login` on its next authenticated request/focus.
23. **AC 23 (E2E / CSP):** WHEN the production frontend bundle (`vite preview`) loads and runs through login, dashboard, and modals, THE BROWSER SHALL emit zero `securitypolicyviolation` events and preserve dark/light theme initialization via `/theme-init.js`.
24. **AC 24 (Docs):** `docs/adr/0006-refresh-token-rotation-and-csp.md`, `AGENTS.md`, `api/.env.example`, and `docs/security/2026-12-28-baseline-audit.md` SHALL reflect the shipped PR 1.2 architecture and invariants.

## Build sequence

S1 → S2 → S3 → S4 → S5 → S6. Each slice ends green on `npm --prefix api test` (and `npm --prefix frontend test` + `build` for S4/S5/S6) before the next starts.

## Verification hand-off

- **Builder:** Antigravity Gemini Neon (`medium`). Writes `.specs/features/refresh-token-rotation-csp/verification.md` with every check's proof output, ADR-0006, and the local `test:e2e:record` PR demo video.
- **Verifier:** Codex GPT-6.2 Sol (`medium`). Independently reruns `checks.md` and runs a scoped `security-audit` over `api/src/modules/auth/`, `api/src/modules/users/`, `api/src/app.setup.ts`, `frontend/src/app/{context,services}/`, and `frontend/csp.ts` against threats T1–T7.
