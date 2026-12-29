# OAuth identity & signup hardening checks

Profile: full
Plan: `.specs/features/oauth-identity-signup-hardening/plan.md`

19 checks in 6 slices · 6 one-way doors · 1 open, of which 0 block

`$API_TEST` below stands for the AGENTS.md integration command prefix:
`TEST_DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' npm --prefix api test --`

One-time local prerequisite after S1 lands: `(cd api && DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' npx prisma migrate reset --force --skip-seed)`. The schema was previously created with `db push`, so it has no `_prisma_migrations` table.

## Checks

### S1 - Normalized emails & database invariant · ~9 files · ~30 KB · ~8k

**C1** - Temp-schema migration test. The test creates the schema `email_mig_<rand>` with a minimal `users` table (`id`, `email`, `password`, `token_version`). It seeds `' Mixed@X.com '` (password), `'oauth@x.com'` (no password) and `'plain@x.com'`, runs the new `migration.sql` with `search_path` set to that schema, and asserts:
- the emails become `mixed@x.com` / `oauth@x.com` / `plain@x.com`
- `email_verified_at` is NULL on every row
- `token_version` is +1 only on the password rows
- `INSERT 'Upper@x.com'` fails with SQLSTATE `23514`

A second case seeds `'a@x.com'` + `'A@x.com'` and asserts the migration raises and both rows are unchanged. The schema is dropped in `finally`. (AC 1, AC 2, AC 4, Door 1, Door 2)
Proof: `$API_TEST email-normalization-migration.spec.ts -t "normalizes emails, adds verification column, bumps password token versions, and aborts on case duplicates"`

**C2** - Through HTTP:
- `POST /auth/signup` with `'  Victim@X.com '` stores `victim@x.com`.
- `POST /auth/signup` with `'VICTIM@x.com'` → `409`.
- `forgot-password`, `otp/request` → `otp/verify`, `reset-password` and `reactivate` with `'ViCtIm@x.com'` all resolve to the same `userId` (the mailer `to` is `victim@x.com`).
- After verification, `signin` with `'VICTIM@X.COM'` → `200`.
- `prisma.user.create({ email: 'Raw@X.com' })` rejects with `23514`.

(AC 3, AC 4, Door 1)
Proof: `$API_TEST oauth-identity-hardening.spec.ts -t "resolves every auth path to one normalized email row"`

**C3** - After `prisma migrate reset --force --skip-seed` on the test schema, `prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --exit-code` exits `0`. This proves the migrations equal `schema.prisma`, and that the raw `CHECK` does not register as drift. CI runs the same two commands in place of `db push --force-reset`. (AC 5, Door 1)
Proof: `cd api && DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' npx prisma migrate reset --force --skip-seed && DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --exit-code`

### S2 - Password signup verification · ~8 files · ~32 KB · ~8k

**C4** - `POST /auth/signup` → `201`, and the body equals exactly `{ verificationRequired: true }` (`accessToken` undefined). The DB row has `emailVerifiedAt === null`. The mailer received one message with `purpose: 'verify_email'` and a 6-digit code. `email_otp_codes` holds one unconsumed row. A 6th signup attempt from one IP within 15 minutes → `429`, and no new user row appears. When the mailer throws, the response is still `201`, the code row is consumed, and the user exists. (AC 6, Door 3)
Proof: `$API_TEST oauth-identity-hardening.spec.ts -t "signup creates an unverified account, mails a verify_email code, and returns no token"`

**C5** - For an unverified user:
- `POST /auth/signin` with a wrong password → `401` and no `code` field.
- With the correct password → `403` and `body.code === 'EMAIL_NOT_VERIFIED'`. The mailer is not called.
- A purge-expired unverified user with the correct password → `403 ACCOUNT_PENDING_DELETION`, because the purge check runs first.

(AC 7, Door 3)
Proof: `$API_TEST oauth-identity-hardening.spec.ts -t "signin reveals EMAIL_NOT_VERIFIED only after the correct password"`

**C6** - `POST /auth/verify-email`:
- Code + wrong password → `400`, and `attempts` becomes 1.
- Code + correct password → `200 { accessToken }`. The token passes `GET /users/me`, `emailVerifiedAt` is set, and the code is consumed.
- Replaying the same code → `400`.
- Five wrong attempts lock the code, so a later correct code + password → `400`.
- After verification, `POST /auth/signin` → `200`.

(AC 8, Door 2, Door 3)
Proof: `$API_TEST oauth-identity-hardening.spec.ts -t "verify-email requires the latest code and the current password"`

**C7** - Pre-hijack regression:
1. The attacker signs up `victim@x.com` with `Attacker@123`.
2. The victim runs `otp/request` + `otp/verify` → `200` token, and `emailVerifiedAt` is still null.
3. The attacker's `signin` → `403 EMAIL_NOT_VERIFIED`. The attacker's `verify-email` with a guessed code → `400`.
4. The victim runs `forgot-password` + `reset-password` with `Victim@123` → `200`. `emailVerifiedAt` is now set and `tokenVersion` is incremented.
5. The attacker's `signin` with `Attacker@123` → `401`. The victim's `signin` with `Victim@123` → `200`.

At no step does the attacker's password yield a token. (AC 9, AC 10, Door 2)
Proof: `$API_TEST oauth-identity-hardening.spec.ts -t "attacker-chosen password on a squatted email never yields a session"`

### S3 - Microsoft identity hardening · ~5 files · ~18 KB · ~5k

**C8** - Pure unit tests (no DB) of `parseMicrosoftIdToken` with tenant `consumers` and client `ms-client-id`, over a base valid claim set (`tid` = 9188040d…, `iss` = `https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0`, `aud` = `ms-client-id`, future `exp`, `sub`):
- `email: 'Erick@Live.com'` + `xms_edov: true` → `verifiedEmail: 'erick@live.com'`.
- `xms_edov` absent, `false`, `'true'` or `1` → `null`.
- `email` absent + `preferred_username: 'victim@x.com'` + `xms_edov: true` → `null`.
- `email_verified: true` without `xms_edov` → `null`.
- The returned profile never contains a `preferred_username` value.

(AC 11, Door 5)
Proof: `npm --prefix api test -- microsoft-id-token.spec.ts -t "derives verifiedEmail only from email plus xms_edov true"`

**C9** - The same unit spec rejects (throws, with a `reason`):
- `aud` ≠ client
- `iss` with a different tenant GUID than `tid`
- `tid` of an Entra tenant while tenant = `consumers`
- an expired `exp`
- a missing `sub`

With tenant = `<guid-A>`, `tid = guid-A` passes and `tid = guid-B` throws. With tenant = `common` and allowlist `guid-A,guid-B`, `guid-B` passes and the consumer tid throws. (AC 12, Door 5)
Proof: `npm --prefix api test -- microsoft-id-token.spec.ts -t "rejects audience, issuer, tenant, expiry, and subject violations"`

**C10** - Adapter configuration:
- Tenant unset → `buildAuthorizationUrl` host path is `/consumers/oauth2/v2.0/authorize`.
- Tenant `common` with no allowlist → `isConfigured() === false`. Booting the app this way, `GET /auth/providers` omits `microsoft` and `GET /auth/oauth/microsoft/start` → `503`.
- Tenant `common` with an allowlist → configured.

Plus an integration test using the real `MicrosoftOAuthAdapter.exchangeCode`, where `vi.stubGlobal('fetch', …)` makes the token endpoint return an unsigned `id_token` with a foreign `tid` → callback `503`, and the `users`/`oauth_accounts` row counts are unchanged. (AC 12, AC 13, Door 5)
Proof: `$API_TEST oauth-identity-hardening.spec.ts -t "pins the Microsoft tenant and disables common without an allowlist"`

### S4 - No OAuth auto-link · ~6 files · ~26 KB · ~7k

**C11** - Existing users `victim@x.com`:
- (a) verified with a password
- (b) unverified with a password
- (c) OAuth-only Google

For each, a public Microsoft callback with an unlinked `sub` and `verifiedEmail: 'victim@x.com'` → `409`, `body.code === 'OAUTH_ACCOUNT_EXISTS'`. `oauth_accounts` gains no row, and `password` and `tokenVersion` are byte-identical before and after. Repeat with Google and `verifiedEmail` derived from `'VICTIM@X.COM'` → `409`. (AC 14, Door 4)
Proof: `$API_TEST oauth-identity-hardening.spec.ts -t "never attaches a social identity to a pre-existing account by email"`

**C12** - Callback cases:
- (a) A linked Microsoft `sub` with `verifiedEmail: null` → `200`, and the token belongs to the linked user.
- (b) An unlinked `sub` with `verifiedEmail: null` → `400 'Verified email is required for social sign-in.'`, and no rows are written.
- (c) An unlinked `sub` with a new verified email → `200`. The user is created with `password: null` and `emailVerifiedAt` not null, plus one link.
- (d) Two concurrent callbacks for two different unlinked `sub`s with the same new email → exactly one `200` and one `409 OAUTH_ACCOUNT_EXISTS`, and one user row.

(AC 15, Door 4)
Proof: `$API_TEST oauth-identity-hardening.spec.ts -t "signs in by link first, requires verified email only for new accounts, and maps create races to 409"`

**C13** - Authenticated `GET /auth/oauth/microsoft/link/start` + `POST …/link/callback` (with the nonce cookie from start) with `verifiedEmail: null` → `200 { linked: true }`. A later public Microsoft callback for that `sub` signs into the same user. Linking a `sub` owned by another user → `409`. A state minted for user A and replayed by user B with B's own cookie → `400`. (AC 16, AC 19, Door 4)
Proof: `$API_TEST oauth-linking.spec.ts -t "links identities without a verified email and keeps user-bound state and 409 conflicts"`

### S5 - Browser nonce binding · ~5 files · ~20 KB · ~5k

**C14** - Login flow:
- `GET /auth/oauth/google/start` → `Set-Cookie` matches `/^fincheck_oauth_nonce=[A-Za-z0-9_-]{43}; Max-Age=600; Path=\/auth\/oauth; HttpOnly; SameSite=Lax$/` (attribute order normalized; no `Secure` over plain HTTP). The decoded state carries `nonceHash === sha256(cookieValue).base64url`.
- Callback with no cookie → `400`, and `googleExchange` was called 0 times.
- Callback with the cookie from a *second* start (a different nonce) → `400`, 0 exchange calls.
- Callback with the matching cookie → `200`, with `Set-Cookie` clearing `fincheck_oauth_nonce` (`Max-Age=0`).
- The `400` responses also clear it.

In an app booted through `configureApp` with `TRUST_PROXY=1`, a start request carrying `X-Forwarded-Proto: https` gets a cookie that includes `Secure`. (AC 17, AC 18, Door 6)
Proof: `$API_TEST oauth-identity-hardening.spec.ts -t "binds login state to an HttpOnly SameSite=Lax nonce cookie"`

**C15** - Link flow (authenticated):
- Callback without the cookie → `400 'Invalid or expired OAuth link state.'`, 0 exchange calls.
- With a mismatched cookie → `400`.
- With the matching cookie and redirect `http://localhost:5173/oauth/callback/microsoft/link` (no query string) → `200`.
- Unauthenticated link callback → `401` (no `@SetPublic()`).

(AC 18, AC 19, Door 6)
Proof: `$API_TEST oauth-linking.spec.ts -t "binds link state to the nonce cookie while keeping userId binding and query-free redirect"`

### S6 - Frontend & E2E · ~10 files · ~40 KB · ~10k

**C16** - Component tests with mocked services:
- Register: submit → `signup` resolves `{ verificationRequired: true }` → `EmailVerificationStep` is visible. Entering a code calls `verifyEmail({ email, code, password })` with the typed password, then `signIn(accessToken)`. **Resend code** calls `requestEmailOtp({ email })`.
- Login: `signin` rejects `403 { code: 'EMAIL_NOT_VERIFIED' }` → `requestEmailOtp` is called once and the same step renders.
- After the flow, `localStorage`/`sessionStorage` and `window.history.state` contain no password string.

(AC 20)
Proof: `npm --prefix frontend test -- EmailVerificationStep.test.tsx -t "verifies email after signup and after an unverified signin without persisting the password"`

**C17** - `OAuthCallback` tests:
- `/oauth/callback/microsoft?code=c&state=s` with `completeOAuth` rejecting `409 { code: 'OAUTH_ACCOUNT_EXISTS', message }` → the alert contains "already exists" and "Connected accounts", and a **Back to sign in** link points to `/login`.
- A service-level test asserts that `startOAuth`, `completeOAuth`, `startOAuthLink` and `completeOAuthLink` call `httpClient` with `withCredentials: true`, and that `signin`/`signup` do not.

(AC 21, Door 6)
Proof: `npm --prefix frontend test -- OAuthCallback.test.tsx -t "shows existing-account guidance and sends credentialed OAuth requests"`

**C18** - Playwright:
- **T3'**: signup `erick.alen@live.com` via API → Microsoft `ms-primary` → **Sign-in failed** with the guidance → email-code sign-in → **Connected accounts** → **Connect Microsoft** → sign out → **Continue with Microsoft** lands in **Erick Live**.
- **T16 CSRF**: context A clicks **Continue with Google**, captures the intercepted callback URL and does not open it. Context B (a fresh browser context) opens that URL → **Sign-in failed**, and B's `localStorage.accessToken` is null.
- T1–T15 still pass, with T6's seed updated: it can no longer rely on auto-link, so it seeds the `ms-primary` link through the link flow.

(AC 22, Door 4, Door 6)
Proof: `npm --prefix frontend run test:e2e -- auth-lifecycle.spec.ts`

### Live & regression gates

**C19** - Live Microsoft verification (manual, roadmap evidence). With the real app registration (`xms_edov` + `email` optional ID-token claims configured), sign in once with a personal account (`@live.com`/`@outlook.com`) and once with an Entra work account if available. Record in `verification.md`: the `tid`, the **names** of the claims present, the `xms_edov` value and `typeof`, and whether `email` is present. Do not record emails or tokens. Expected outcomes:
- Entra verified domain → `xms_edov: true` → new account allowed.
- MSA → record the observed behaviour. If `xms_edov` is absent, confirm the `400` on new-account creation and a successful **Connect Microsoft** from Connected accounts.

(AC 11, AC 13, Open-1)
Proof: manual run against `npm --prefix api run start:dev` + `npm --prefix frontend run dev`. A temporary `debug` log `oauth_microsoft_claim_names` (claim names + `xms_edov` only) is printed and removed before merge.

Full regression (every existing suite, including `AuthGuard` invariants, anti-lockout and the deletion grace period):
`$API_TEST` (no filter) · `npm --prefix api run build` · `npm --prefix frontend test` · `npm --prefix frontend run build` · `npm --prefix frontend run test:e2e` · then `npm --prefix frontend run test:e2e:record` for the PR video.

## Door proofs

| Door | Proven by |
| --- | --- |
| 1. Normalized email storage (`CHECK` + migration rewrite, fail on dupes) | C1, C2, C3 |
| 2. Verification semantics & backfill (all NULL, `tokenVersion` bump, transitions) | C1, C6, C7 |
| 3. Signup/verify API contract (`201` no token, `verify-email`, `EMAIL_NOT_VERIFIED`) | C4, C5, C6, C16 |
| 4. No OAuth auto-link (`409 OAUTH_ACCOUNT_EXISTS`, link-first) | C11, C12, C13, C18 |
| 5. Microsoft identity contract (`xms_edov`, no `preferred_username`, `aud`/`iss`/`tid`/`exp`, tenant default) | C8, C9, C10, C19 |
| 6. Browser-bound state (nonce cookie attributes, hash binding, same-site) | C14, C15, C17, C18 |

## Coverage

| Set (size) | Member -> proof | Unproven |
| --- | --- | --- |
| `POST /auth/signup` statuses (4) | `201` C4 · `400` C2 (invalid email after trim) · `409` C2 · `429` C4 | - |
| `POST /auth/verify-email` statuses (4) | `200` C6 · `400` C6, C7 · `403` C6 (purge-expired variant asserted in the same test) · `429` C6 (11th call) | - |
| `POST /auth/signin` statuses (5) | `200` C2, C6 · `401` C5, C7 · `403 EMAIL_NOT_VERIFIED` C5, C7 · `403 ACCOUNT_PENDING_DELETION` C5 · `429` existing `hardening.spec.ts` | - |
| `POST /auth/oauth/:provider/callback` statuses (5) | `200` C12, C14 · `400` state/nonce C14 · `400` unverified new account C12 · `409` C11, C12 · `503` C10 | - |
| `POST /auth/oauth/:provider/link/callback` statuses (5) | `200` C13, C15 · `400` C13, C15 · `401` C15 · `409` C13 · `503` existing `oauth-linking.spec.ts` | - |
| `GET …/start` + `…/link/start` cookie attributes (6) | `HttpOnly`, `SameSite=Lax`, `Path=/auth/oauth`, `Max-Age=600`, `Secure` on TLS, absent `Secure` on HTTP: C14 | - |
| `emailVerifiedAt` transitions (6) | signup→null C4 · OAuth create→set C12 · backfill→null C1 · verify-email→set C6 · reset→set C7 · otp/verify→unchanged C7 | - |
| Microsoft claim inputs (9) | `xms_edov` true/absent/false/string/number C8 · `preferred_username` C8 · `email_verified` C8 · `aud`/`iss`/`tid`/`exp`/`sub` C9 | Live MSA `xms_edov` emission: C19 (manual) |
| Microsoft tenant modes (4) | unset→`consumers` C10 · GUID C9 · `common`+allowlist C9, C10 · `common` no allowlist C10 | - |
| Existing-account kinds on OAuth email match (3) | verified-password · unverified-password · OAuth-only: C11 | - |
| Email entry points (9) | signup, signin, verify-email, forgot, reset, otp/request, otp/verify, reactivate: C2 · OAuth providers: C8, C11 | - |

## Swept

- validation: C2, C4, C8, C9 (trim/lowercase at DTO, `IsEmail` after transform, strict boolean `xms_edov`, claim shape)
- failure modes: C4 (mail delivery failure), C10 (foreign `tid` → `503` with no writes), C12 (create race → `409`), C14/C15 (missing or mismatched nonce rejects before the provider call)
- idempotency: C6 (code replay rejected; verify on an already-verified user is a plain sign-in), C1 (re-running the migration is impossible by Prisma ledger; the normalization `UPDATE` is guarded with `WHERE email <> lower(btrim(email))`)
- authorization: C5, C7 (password never sufficient while unverified), C11 (no cross-account attach), C13/C15 (user-bound link state, `AuthGuard` on link routes), full regression (AuthGuard `tokenVersion` → `passwordChangedAt` → `deletedAt` order)
- concurrency: C6 (`FOR UPDATE` on the code row), C12 (unique `users.email` + `P2002` → `409`)
- data lifecycle: C1 (one-way rewrite + backfill), C4 (superseded codes consumed), C14 (cookie cleared on every callback)
- dependency failure: C4 (mailer down), C10 (provider unconfigured / claim rejection)
- state transitions: `emailVerifiedAt` row in Coverage (all six edges)
- observability: C4, C5, C11, C14 assert the structured events `signup_verification_requested`, `signin_rejected_unverified`, `oauth_login_rejected_existing_account` and `oauth_state_rejected` with `reason`. Logged payloads never contain email, code, password, state or nonce. Each test greps the captured logger output for the seeded email and code and expects no match.
- security regression: C7 (T2 pre-hijack), C11 (T1 takeover), C14 + C18 (T4 login CSRF), C1 (T5 forced re-verification of legacy passwords)

## Open

- **Open-1 (non-blocking):** whether personal Microsoft account ID tokens emit `xms_edov` once it is configured. Resolved by C19. Both outcomes are safe by design. Only Microsoft-based new-account creation for MSA users depends on it.
