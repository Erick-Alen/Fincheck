# Refresh token rotation, reuse detection & CSP checks

Profile: full
Plan: `.specs/features/refresh-token-rotation-csp/plan.md`

20 checks in 6 slices · 6 one-way doors · 1 open, of which 0 block

`$API_TEST` below stands for the AGENTS.md integration command prefix:
`TEST_DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' npm --prefix api test --`

One-time local prerequisite after S1 lands:
`(cd api && DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' npx prisma migrate reset --force --skip-seed)`.

## Checks

### S1 - `RefreshToken` schema, 15m TTL & session issuance · ~8 files · ~28 KB · ~7k

**C1** - Migration & Prisma drift proof. Reset the disposable `expense_chat_test` schema with all migrations including `add_refresh_tokens`, run `prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --exit-code` (must exit `0`), and verify in PostgreSQL that `refresh_tokens` enforces unique `token_hash`, unique `replaced_by_id`, and cascades on `users` deletion. (AC 1, Door 1)
Proof: `cd api && DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' npx prisma migrate reset --force --skip-seed && DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --exit-code`

**C2** - All five public session-issuing routes (`POST /auth/signin`, `POST /auth/verify-email`, `POST /auth/oauth/:provider/callback`, `POST /auth/otp/verify`, `POST /auth/reactivate`):
- Decode the returned JWT: `exp - iat === 900` (15m) and `typeof authTime === 'number'`.
- `Set-Cookie` contains `fincheck_refresh_token=<43-char-base64url>; Max-Age=<~604800>; Path=/auth; HttpOnly; SameSite=Lax` (no `Secure` over plain HTTP).
- DB `refresh_tokens` holds a row with `tokenHash === sha256(rawCookie).hex`, `revokedAt === null`, `replacedById === null`, and never stores the raw cookie string.
- Behind `TRUST_PROXY=1` + `X-Forwarded-Proto: https` (or `NODE_ENV=production`), `Set-Cookie` includes `; Secure`.
- Captured structured logs never contain the raw refresh token, `tokenHash`, or `accessToken`. (AC 2, Door 1, Door 2)
Proof: `$API_TEST refresh-token-rotation.spec.ts -t "issues 15m access tokens with authTime and HttpOnly refresh cookies across all login paths"`

**C3** - OAuth dual `Set-Cookie` preservation. `POST /auth/oauth/google/callback` with a valid `fincheck_oauth_nonce` cookie returns `200` with **both** `Set-Cookie` headers present in `res.headers['set-cookie']`:
- one clearing `fincheck_oauth_nonce=` with `Max-Age=0; Path=/auth/oauth`
- one setting `fincheck_refresh_token=<token>` with `Path=/auth; HttpOnly; SameSite=Lax`
Neither overwrites or duplicates the other. (AC 3, Door 2)
Proof: `$API_TEST refresh-token-rotation.spec.ts -t "preserves both nonce clear and refresh set-cookie headers on OAuth callback"`

### S2 - Rotation, reuse detection, CSRF defense & signout · ~6 files · ~34 KB · ~9k

**C4** - Happy-path rotation on `POST /auth/refresh`:
- Sending cookie `T1` + `X-Fincheck-CSRF: 1` + allowed `Origin` returns `200 { accessToken: AT2 }` + `Set-Cookie: fincheck_refresh_token=T2` (`T2 !== T1`).
- `T1` in DB has `revokedAt !== null` and `replacedById === T2.id`; `T2` has the same `familyId`, same `authenticatedAt`, and `revokedAt === null`.
- `AT2` carries the exact same `authTime` as `AT1` and passes `GET /users/me`.
- Chaining `T2` → `T3` succeeds identically. (AC 4, Door 3)
Proof: `$API_TEST refresh-token-rotation.spec.ts -t "rotates refresh tokens linearly within the same family while preserving authenticatedAt"`

**C5** - Reuse detection & cross-device isolation:
- User signs in on Device A (Family A: `T1_A`) and Device B (Family B: `T1_B`, `AT_B`).
- Device A rotates `T1_A` → `T2_A` (getting `AT2_A`).
- Replay of `T1_A` to `POST /auth/refresh` returns `401` and clears `fincheck_refresh_token`.
- DB confirms all rows in Family A (`T1_A`, `T2_A`) now have `revokedAt !== null`, and `users.token_version` incremented by `1`.
- `AT2_A` immediately fails `GET /users/me` with `401` (attacker's 15m token is dead at t=0).
- `T2_A` fails `POST /auth/refresh` with `401`.
- Replaying `T1_A` a **second** time returns `401` without incrementing `users.token_version` again.
- Device B's old `AT_B` returns `401` (new `tokenVersion`), then Device B calls `POST /auth/refresh` with `T1_B` → `200 { accessToken: AT2_B }` (Family B was never revoked), and `AT2_B` passes `GET /users/me`.
- Structured log contains `refresh_token_reuse_detected` with `familyId`, `revokedCount: 1`, `tokenVersionBumped: true`, and zero raw tokens or hashes. (AC 5, Door 3)
Proof: `$API_TEST refresh-token-rotation.spec.ts -t "revokes entire family and bumps tokenVersion on rotated token reuse while keeping other families recoverable"`

**C6** - Concurrency race under `SELECT … FOR UPDATE`. Fire two simultaneous `Promise.all` `POST /auth/refresh` requests carrying the same valid token `T1`:
- Exactly one resolves `200` and one resolves `401` (with clear cookie).
- After both finish, the entire `familyId` is revoked (`0` active rows) and `users.token_version` was bumped, proving `FOR UPDATE` prevented dual-issuance and detected the replay. (AC 6, Door 3)
Proof: `$API_TEST refresh-token-rotation.spec.ts -t "serializes concurrent refreshes with FOR UPDATE and revokes family on duplicate replay"`

**C7** - Expiry, absolute ceiling, unknown/missing cookie & deletion grace period:
- Missing cookie → `401` + clear cookie.
- Unknown cookie → `401` + clear cookie.
- Expired `expiresAt` (`expiresAt <= now`) → `401` + clear cookie + row marked `revokedAt`.
- Past 30-day absolute ceiling (`authenticatedAt` 31 days ago) → `401` + clear cookie.
- User inside 30-day deletion grace period (`deletedAt = now - 1d`, `scheduledPurgeAt = now + 29d`) → `POST /auth/refresh` returns `200` with rotated cookie; minted access token passes `GET /users/me` (`200`) and fails `POST /bank-accounts` (`403 ACCOUNT_PENDING_DELETION`).
- User whose `scheduledPurgeAt <= now` → `POST /auth/refresh` returns `401`, revokes family, and clears cookie. (AC 7, Door 3)
Proof: `$API_TEST refresh-token-rotation.spec.ts -t "enforces sliding/absolute expiry, purges expired accounts, and allows refresh during 30-day grace period"`

**C8** - CSRF enforcement on `POST /auth/refresh` and `POST /auth/signout`:
- Missing `X-Fincheck-CSRF` header (even with valid cookie) → `403`, `body.code === 'CSRF_CHECK_FAILED'`, and DB confirms the refresh token is still active (`revokedAt === null`, unrotated).
- Wrong `X-Fincheck-CSRF: 0` → `403 CSRF_CHECK_FAILED`, token untouched.
- Valid `X-Fincheck-CSRF: 1` + disallowed `Origin: https://evil.example` → `403 CSRF_CHECK_FAILED`, token untouched.
- Valid `X-Fincheck-CSRF: 1` + allowed `Origin` → succeeds (`200` / `204`). (AC 8, Door 4)
Proof: `$API_TEST refresh-token-rotation.spec.ts -t "rejects missing CSRF header or disallowed Origin with 403 before touching tokens"`

**C9** - `POST /auth/signout` server-side revocation & idempotency:
- User signs in on Device A (Family A) and Device B (Family B).
- Device A calls `POST /auth/signout` with cookie `T1_A` and `X-Fincheck-CSRF: 1` (no `Authorization` header, simulating expired access token) → `204` + clear cookie.
- Family A rows have `revokedAt !== null`; `users.token_version` is unchanged; replaying `T1_A` to `POST /auth/refresh` returns `401` (and does NOT bump `tokenVersion`).
- Device B's `T1_B` still rotates cleanly (`200`).
- Calling `POST /auth/signout` again with no cookie → `204` + clear cookie. (AC 9, Door 2, Door 4)
Proof: `$API_TEST refresh-token-rotation.spec.ts -t "revokes only the current family on signout and remains idempotent without an access token"`

### S3 - `setPassword` (M3), `resetPassword` & account deletion revocation · ~6 files · ~26 KB · ~7k

**C10** - `POST /users/me/password` session revocation + fresh caller session (both change and initial password):
- User signs in on Device A (`AT_A`, `T_A`) and Device B (`AT_B`, `T_B`).
- Device A calls `POST /users/me/password` → `200`, body includes `{ message, accessToken: AT_A2 }`, `Set-Cookie` sets `fincheck_refresh_token=T_A2`.
- `users.token_version` incremented by `1` and `users.password_changed_at` is set.
- Both `T_A` and `T_B` are revoked in DB (`revokedAt !== null`) and fail `POST /auth/refresh` with `401`.
- Both `AT_A` and `AT_B` fail `GET /users/me` with `401`.
- `AT_A2` passes `GET /users/me` (`200`), and `T_A2` rotates cleanly via `POST /auth/refresh` (`200`). (AC 10, Door 5)
Proof: `$API_TEST set-password-hardening.spec.ts -t "revokes all existing access and refresh sessions and issues a fresh session to the caller"`

**C11** - Initial password setup recent-auth gate (`REAUTH_REQUIRED`) & rate limiting:
- OAuth-only user (`password === null`) with fresh `authTime` (just logged in) sets initial password → `200 { message, accessToken }`.
- OAuth-only user with an access token whose `authTime` is 16 minutes old (e.g., refreshed from a session whose `authenticatedAt` was > 15m ago) calls `POST /users/me/password` → `403`, `body.code === 'REAUTH_REQUIRED'`, `user.password` stays `null`, and existing refresh tokens remain unrevoked.
- Password user submitting 5 wrong `currentPassword` attempts → `400` each; 6th attempt → `429` even from a different `X-Forwarded-For` IP. (AC 11, AC 12, Door 5)
Proof: `$API_TEST set-password-hardening.spec.ts -t "requires recent interactive authentication for initial password setup and rate-limits failed password checks"`

**C12** - `resetPassword` and `confirmAccountDeletion` global refresh revocation + `AuthGuard` ordering invariant:
- User signs in (`AT_1`, `T_1`), completes `POST /auth/reset-password` → `200` + clear cookie; `T_1` is revoked in DB and fails `POST /auth/refresh` (`401`).
- Another user signs in (`AT_2`, `T_2`), completes `POST /users/me/delete/confirm` → `200` + clear cookie; `T_2` is revoked in DB and fails `POST /auth/refresh` (`401`); `AT_2` fails `POST /bank-accounts` with `401` (NOT `403 ACCOUNT_PENDING_DELETION`, proving `tokenVersion` is still checked before `deletedAt`). (AC 13, Door 5)
Proof: `$API_TEST set-password-hardening.spec.ts -t "revokes all refresh families on password reset and account deletion while preserving AuthGuard check order"`

**C13** - Existing `oauth-linking.spec.ts` updated for M3 contract: after `POST /users/me/password`, asserts the old `accessToken` is now rejected (`401`) and continues unlinking Google with `res.body.accessToken` (`200`). (AC 10, Door 5)
Proof: `$API_TEST oauth-linking.spec.ts`

### S4 - Content Security Policy on API & Frontend · ~6 files · ~18 KB · ~5k

**C14** - API Helmet CSP split (extended `hardening.spec.ts`):
- `GET /health` and `GET /docs-json` return `content-security-policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, plus `x-content-type-options: nosniff`, `x-frame-options: SAMEORIGIN`, and no `x-powered-by`.
- `GET /docs/` returns `200` with Swagger-scoped CSP containing `default-src 'self'`, `script-src 'self'`, `style-src 'self' 'unsafe-inline'`, `img-src 'self' data:`, `frame-ancestors 'none'`, and NOT containing `upgrade-insecure-requests` or `script-src.*'unsafe-inline'`. (AC 14, AC 15, Door 6)
Proof: `$API_TEST hardening.spec.ts -t "enforces strict API CSP on JSON routes and Swagger-scoped CSP on /docs"`

**C15** - Frontend CSP builder & production build artifact verification:
- Unit test for `buildFrontendCsp`: production policy has `script-src 'self'` (no `'unsafe-inline'`, no `'unsafe-eval'`), includes `VITE_API_URL` origin in `connect-src`, includes `frame-ancestors 'none'` only when `forMeta: false`.
- Build check (`npm --prefix frontend run build`): asserts `frontend/index.html` has `<script src="/theme-init.js"></script>` and zero inline `<script>` tags, `frontend/dist/theme-init.js` exists, and `frontend/dist/index.html` contains `<meta http-equiv="Content-Security-Policy"` with `script-src 'self'` and without `'unsafe-inline'` in `script-src` or `frame-ancestors` in `<meta>`. (AC 16, Door 6)
Proof: `npm --prefix frontend test -- csp.test.ts && npm --prefix frontend run build`

### S5 - Frontend in-memory token, boot refresh, 401 retry & cross-tab signout · ~14 files · ~48 KB · ~12k

**C16** - `httpClient` single-flight refresh & 401 retry unit tests:
- Two concurrent `GET /bank-accounts` and `GET /transactions` calls both return `401` on attempt 1 → `POST /auth/refresh` (with `withCredentials: true` and `X-Fincheck-CSRF: 1`) is called **exactly once** → both original requests are retried once with the new Bearer header and resolve `200`.
- When `POST /auth/refresh` fails `401`, `unauthorizedHandler` fires **once**, in-memory token becomes `null`, and the requests reject.
- A `401` from `POST /auth/signin` does NOT trigger `POST /auth/refresh`. (AC 17, AC 19, Door 4, Door 6)
Proof: `npm --prefix frontend test -- httpClient.refresh.test.ts`

**C17** - `AuthProvider` boot refresh, legacy storage scrub, `signOut` revocation, cross-tab `BroadcastChannel` logout, and `ConnectedAccountsModal` token update:
- Boot with pre-existing legacy `localStorage.accessToken = 'stale'`: key is scrubbed immediately; silent `POST /auth/refresh` runs once; on `200` mounts Dashboard with `localStorage.accessToken === null`; on `401` renders `/login` with zero error toasts.
- Clicking **Sign out** calls `POST /auth/signout` (`withCredentials: true`, `X-Fincheck-CSRF: 1`), clears in-memory token, and broadcasts `{ type: 'signed_out' }` on `BroadcastChannel('fincheck:auth')`; receiving `{ type: 'signed_out' }` in a second mounted tab signs it out without calling `/auth/signout` again.
- `ConnectedAccountsModal` calls `signIn(res.accessToken)` before refetching `GET /users/me/connections` after `setPassword` succeeds, and `setPassword` passes `withCredentials: true`.
- `OAuthCallback.test.tsx` asserts `withCredentials: true` on session routes (including `signin`, `verifyEmail`, `verifyEmailOtp`, `refresh`, `signout`, OAuth routes) and `undefined` on `signup`. (AC 17, AC 18, AC 20)
Proof: `npm --prefix frontend test`

### S6 - Playwright E2E, live production CSP verification & regression · ~6 files · ~28 KB · ~7k

**C18** - Playwright E2E (`T1–T18`):
- **T5 updated:** asserts `localStorage.getItem('accessToken') === null` and `sessionStorage.length === 0` while authenticated, and still proves `GET /users/admin/summary` returns `403`.
- **T17 (reload persistence & signout revocation):** signs in → asserts `fincheck_refresh_token` cookie exists with `httpOnly: true, sameSite: 'Lax', path: '/auth'` and `localStorage.accessToken === null` → `page.reload()` stays on Dashboard (silent refresh) → clicks **Sign out** → lands on `/login` → `page.reload()` stays on `/login` → replaying the captured pre-signout cookie directly to `POST /auth/refresh` returns `401`.
- **T18 (theft/reuse detection E2E):** signs in → captures cookie `T1` via `context.cookies()` → triggers a reload (rotating `T1` → `T2` in browser) → replays stale `T1` via `request.post('/auth/refresh')` with `X-Fincheck-CSRF: 1` → receives `401` → triggers focus/request in browser → browser is evicted to `/login` (`Session expired!`) and `page.reload()` stays on `/login`.
- T1–T16 (including T6–T11 `setPassword` + OAuth link callback after full-page redirect, T12–T15 deletion grace-period reload, and T16 OAuth login CSRF) all remain green. (AC 21, AC 22, Door 2, Door 3, Door 5)
Proof: `npm --prefix frontend run test:e2e -- auth-lifecycle.spec.ts`

**C19** - Production CSP & theme-init browser check (Open-1 resolution). Serve the built SPA via `vite preview` against the running API (and load Swagger `/docs` on the API):
- Assert HTTP `Content-Security-Policy` header on `/` contains `script-src 'self'` and `frame-ancestors 'none'`.
- Assert `/theme-init.js` loads `200` and applies `dark` class from `localStorage['fincheck:theme'] = 'dark'` before render.
- Attach a `page.on('console')` and `document.addEventListener('securitypolicyviolation', …)` listener across `/login`, Dashboard, Connected Accounts modal, and API `/docs` → **0 CSP violations**. (AC 15, AC 16, AC 23, Open-1)
Proof: `npm --prefix frontend run build && npm --prefix frontend run test:e2e -- csp-preview.spec.ts`

**C20** - ADR-0006 & documentation sync check. Confirm `docs/adr/0006-refresh-token-rotation-and-csp.md` exists and covers Doors 1–6 and the multi-tab 0ms single-use tradeoff; `AGENTS.md`, `api/.env.example`, and `docs/security/2026-12-28-baseline-audit.md` are updated; and no stale references to `storageKeys.ACCESS_TOKEN` remain in `frontend/src/`. (AC 24)
Proof: `test -f docs/adr/0006-refresh-token-rotation-and-csp.md && ! grep -rn "storageKeys\.ACCESS_TOKEN" frontend/src/`

### Live & regression gates

Full regression before PR hand-off:
1. `$API_TEST` (entire API suite, no filter)
2. `npm --prefix api run build`
3. `npm --prefix frontend test`
4. `npm --prefix frontend run build`
5. `npm --prefix frontend run test:e2e`
6. `npm --prefix frontend run test:e2e:record` (local PR demo video for Wave 1 row 1.2)

## Door proofs

| Door | Proven by |
| --- | --- |
| 1. `refresh_tokens` schema & opaque SHA-256 token format | C1, C2 |
| 2. Refresh cookie (`fincheck_refresh_token`, `Path=/auth`, `HttpOnly`, `SameSite=Lax`, `Secure`) + dual-cookie helper | C2, C3, C9, C18 |
| 3. Strict single-use rotation (`FOR UPDATE`), reuse detection (`familyId` + `tokenVersion`), 7d/30d bounds | C4, C5, C6, C7, C18 |
| 4. CSRF defense (`X-Fincheck-CSRF: 1` + `Origin` allowlist) on `/auth/refresh` & `/auth/signout` | C8, C9, C16, C17 |
| 5. `setPassword` revocation, fresh caller session, 15m `authTime` gate & rate limit | C10, C11, C12, C13, C17 |
| 6. Split API/Swagger CSP + external `/theme-init.js` + strict production SPA CSP & in-memory token | C14, C15, C16, C17, C19 |

## Coverage

| Set (size) | Member -> proof | Unproven |
| --- | --- | --- |
| Session-issuing routes (7) | `signin` C2 · `verify-email` C2 · `oauth/callback` C2, C3 · `otp/verify` C2 · `reactivate` C2 · `refresh` C4 · `users/me/password` C10 | - |
| `POST /auth/refresh` statuses (4) | `200` C4, C7 · `401` C5, C6, C7 · `403 CSRF_CHECK_FAILED` C8 · `429` C8 (31st call) | - |
| `POST /auth/signout` statuses (3) | `204` C9 · `403 CSRF_CHECK_FAILED` C8 · `429` global throttle | - |
| `POST /users/me/password` statuses (6) | `200` C10, C11 · `400` C11, C13 · `401` C10 (old token) · `403 REAUTH_REQUIRED` C11 · `403 ACCOUNT_PENDING_DELETION` existing deletion spec · `429` C11 | - |
| Refresh cookie attributes (6) | `HttpOnly`, `SameSite=Lax`, `Path=/auth`, `Max-Age`, `Secure` on TLS/prod, absent `Secure` on HTTP: C2, C18 | - |
| `RefreshToken` state transitions (7) | issue→Active C2 · rotate→Rotated+Active C4 · signout→Revoked C9 · password/reset/delete→Revoked C10, C12 · expiry→Expired C7 · reuse→FamilyRevoked+tokenVersionBump C5, C6 · grace-period→Rotated C7 | - |
| Global revocation triggers (3) | `setPassword` C10 · `resetPassword` C12 · `confirmAccountDeletion` C12 | - |
| CSP surfaces (4) | API JSON routes C14 · API `/docs` C14, C19 · Frontend build `<meta>` + `vite preview` header C15, C19 · Frontend dev server header C15, C18 | - |
| Frontend auth recovery paths (5) | cold boot refresh C17, C18 · OAuth link redirect boot refresh C18 · concurrent 401 single-flight retry C16 · failed refresh eviction C16, C18 · cross-tab BroadcastChannel signout C17 | - |

## Swept

- validation: C2 (cookie/token format), C8 (CSRF header + `Origin`), C11 (`currentPassword` & `MinLength(8)`), C15 (CSP directive assertions)
- failure modes: C5 (reuse replay), C7 (expired/missing/unknown/purged), C8 (CSRF blocked before DB write), C16 (refresh fails on 401 retry → single eviction)
- idempotency: C5 (second replay of already-revoked family does not re-bump `tokenVersion`), C9 (repeated `POST /auth/signout` without cookie returns `204`)
- authorization: C5 (cross-device family isolation), C10 (old access & refresh tokens immediately rejected), C11 (`REAUTH_REQUIRED` on stale `authTime`), C12 (`AuthGuard` `tokenVersion` → `passwordChangedAt` → `deletedAt` order), C18 (T5 RBAC `403`)
- concurrency: C6 (`SELECT … FOR UPDATE` parallel refresh race), C16 (frontend single-flight refresh lock across concurrent 401s)
- data lifecycle: C1 (cascade delete on user purge), C3 (dual `Set-Cookie` preservation), C7 (7d sliding / 30d absolute ceiling), C17 (legacy `localStorage.accessToken` scrub)
- dependency failure: C17 (`signOut` clears local session even if `/auth/signout` network call fails)
- state transitions: `RefreshToken` row in Coverage (all 7 transitions)
- observability: C2, C5, C8, C10 assert structured events (`session_issued`, `refresh_token_rotated`, `refresh_token_reuse_detected`, `auth_csrf_rejected`, `password_updated`) and grep captured logs to prove zero leakage of raw refresh tokens, `tokenHash`, cookies, `accessToken`, or passwords
- security regression: C5 + C18 (T2 theft/reuse), C8 (T3 CSRF), C10 + C13 (T4 M3 password change revocation), C11 (T5 M3 initial password reauth), C9 + C18 (T6 signout revocation), C14 + C15 + C19 (T1/T7 CSP & zero Web Storage token)

## Open

- **Open-1 (non-blocking):** confirm zero runtime `securitypolicyviolation` events in Chromium against the built `vite preview` bundle and API `/docs` (covering Radix UI, `react-hot-toast`, Swiper, Google Fonts, and `/theme-init.js`). Resolved automatically by C19 during build.
