# OAuth identity & signup hardening (PR 1.1b — H1, H2, M1)

Profile: full
Findings: `H1`, `H2`, `M1` in [`docs/security/2026-12-28-baseline-audit.md`](../../../docs/security/2026-12-28-baseline-audit.md)
Roadmap row: **1.1b** in [`docs/roadmap.md`](../../../docs/roadmap.md)
Companion ADR (written during build): `docs/adr/000N-oauth-identity-and-email-verification.md` — next free number; the roadmap pre-assigns 0004 to PR 1.2, so the coordinator picks 0004 or 0005 before build.

## Problem

Three defects combine to let an outsider take over or share a Fincheck account:

1. **H1:** `MicrosoftOAuthAdapter.exchangeCode` uses `preferred_username` as the email when `email` is missing, and it treats the email as verified (`Boolean(email)`) when Microsoft sends no explicit claim. The default tenant is `common`, so any Entra tenant or personal account can present any email string.
2. **H2:** `AuthService.signup` creates a password account for any email without proof of ownership, and it issues an access token immediately. `AuthService.completeOAuth` then silently attaches any Google or Microsoft identity whose email matches an existing account (pre-hijack). Email lookups are inconsistent: `signup` and `signin` use an exact `findUnique`, the other paths use `mode: 'insensitive'`. As a result, `Victim@x.com` and `victim@x.com` can both exist.
3. **M1:** the OAuth `state` JWT is self-contained. Any browser that opens `/oauth/callback/:provider?code=…&state=…` completes the attacker's flow (login CSRF).

When this ships:

- A Microsoft or Google identity can sign in only through the `OAuthAccount` link it owns, or by creating a **new** account for a provider-verified email that no Fincheck user has.
- Password accounts must prove inbox ownership with a code before they can sign in with the password.
- Every user email is stored normalized with a database-enforced invariant.
- Every OAuth callback must come from the browser that started the flow.

## Threat model (what each change defeats)

| # | Attacker capability | Attack today | Defeated by |
| --- | --- | --- | --- |
| T1 | Controls a Microsoft identity in any tenant, or a personal account, with `email`/`preferred_username` = victim's email | Signs in with Microsoft and receives the victim's token (H1) | Door 4 (no auto-link) + Door 5 (`xms_edov === true` only, no `preferred_username`, tenant pinning) |
| T2 | Knows the victim's email before the victim signs up | Signs up `victim@x.com` with their own password. The victim later uses Google and lands in the attacker's account; the attacker reads the data with the password (H2) | Door 4 (no auto-link) + Door 2 (password usable only after code + password proof) |
| T3 | Case variants | Creates `Victim@x.com` next to `victim@x.com`, so matching is undefined | Door 1 (normalized storage + `CHECK` + existing unique index) |
| T4 | Gets the victim to open a crafted callback URL | Victim is silently signed into the attacker's account (M1) | Door 6 (HttpOnly nonce cookie bound to `state.nonceHash`) |
| T5 | Pre-hijacked accounts that already exist (auto-linked before this PR) | Attacker keeps a live session or password access | Migration bumps `tokenVersion` for password users. The password then needs an inbox code (Door 2), which only the victim receives |

## Flow

Reuses `AuthService` (exists), `OAuthProviderRegistry` (exists), `PasswordResetMailer` (exists), `EmailOtpCode` table and its locked-redeem logic (exists), `AuthGuard` (exists, **unchanged**), `OAuthLinkController` (exists), `OAuthCallback` page (exists), Login OTP UI (exists), and `ConnectedAccountsModal` (exists).

### A. Password signup & verification (H2)

1. `POST /auth/signup { name, email, password }`. The DTO normalizes `email` (`trim().toLowerCase()`). If any user already has that email, the response is `409` (unchanged, L2 is out of scope). Otherwise the user is created with `emailVerifiedAt = null` and default categories. A 6-digit code is written to `email_otp_codes`, superseding older unconsumed codes, and is mailed with `purpose: 'verify_email'`. The response is `201 { verificationRequired: true }` with **no access token**. The `otpRequestBuckets` email+IP limit runs **before** the user is created, so `429` creates nothing. If mail delivery fails, the user is still created, the code is marked consumed, the response is still `201`, and `email_verification_delivery_failed` is logged. The user recovers with **Resend code**.
2. The Register page switches in place to `EmailVerificationStep`. The password stays in React state only and never goes into router state or storage. **Resend code** calls `POST /auth/otp/request` (exists).
3. `POST /auth/verify-email { email, code, password }` (new). It runs in one transaction:
   1. Load the user by normalized email.
   2. `SELECT … FOR UPDATE` the latest `email_otp_codes` row.
   3. Apply the existing checks: expiry, consumed, 5 attempts, constant-time hash compare.
   4. **Also** require `user.password !== null && bcrypt.compare(password, user.password)`. A valid code with a wrong password counts as a failed attempt.
   5. On success, consume the code, set `emailVerifiedAt = coalesce(emailVerifiedAt, now)`, run `assertNotPurged`, and return `200 { accessToken }`.
   6. Every failure returns `400 'Invalid or expired verification code.'`.
4. `POST /auth/signin`. If the password is wrong → `401` (unchanged). If the password is correct, run `assertNotPurged` first. Then, if `emailVerifiedAt === null`, return `403 { code: 'EMAIL_NOT_VERIFIED', message: 'Verify your email to continue.' }`. The unverified state is revealed **only after the correct password**. Sign-in does **not** send mail. On `EMAIL_NOT_VERIFIED`, the Login page calls `POST /auth/otp/request` itself and shows `EmailVerificationStep`, reusing the typed password from form state.
5. `POST /auth/reset-password` success also sets `emailVerifiedAt = coalesce(emailVerifiedAt, now)`: the inbox owner just chose the password. It already increments `tokenVersion`.
6. `POST /auth/otp/verify` (email-code sign-in) on an unverified account issues a token but does **not** change `emailVerifiedAt`. The untrusted password stays gated, and the OTP holder (inbox owner) can use the account or reset the password.

### B. OAuth login without auto-link (H1, H2)

1. `GET /auth/oauth/:provider/start?redirectUri=…` signs `state` with `nonceHash` (see C), sets the nonce cookie and returns `{ authorizationUrl }`.
2. `POST /auth/oauth/:provider/callback { code, state, redirectUri }` (cookie attached):
   1. Verify the `state` signature, `kind === 'oauth_state'`, provider and `redirectUri` (unchanged), **plus** `sha256(cookie) === state.nonceHash`. Any mismatch returns `400 'Invalid or expired OAuth state.'` **before** the code exchange. Clear the cookie.
   2. `adapter.exchangeCode` → `OAuthProfile { providerAccountId, verifiedEmail: string | null, name }`.
   3. Transaction:
      - **(a)** Look up the link by `(provider, providerAccountId)`. If found, sign in that user. Email is **not** consulted.
      - **(b)** No link and `verifiedEmail === null` → `400 'Verified email is required for social sign-in.'`.
      - **(c)** No link, and a user with `email === verifiedEmail` exists (verified or not) → `409 { code: 'OAUTH_ACCOUNT_EXISTS', message: 'An account with this email already exists. Sign in with your password or an email code, then connect <Provider> from Connected accounts.' }`. No row is written.
      - **(d)** Otherwise create the user (`password: null`, `emailVerifiedAt: now`) and the link. A concurrent create raises `P2002` on `email`, which maps to the same `409`.
3. `assertNotPurged` and the token are unchanged.

### C. Browser nonce binding on `state` (M1)

1. Both start routes (`/auth/oauth/:provider/start` and `/auth/oauth/:provider/link/start`) generate `nonce = randomBytes(32).base64url`. They put `nonceHash = sha256(nonce).base64url` into the signed `state`. The response sets `Set-Cookie: fincheck_oauth_nonce=<nonce>; HttpOnly; SameSite=Lax; Path=/auth/oauth; Max-Age=600` and adds `; Secure` when `req.secure` (TLS directly or behind `TRUST_PROXY`).
2. Both callback routes read `fincheck_oauth_nonce` from the `Cookie` header (small `readCookie` helper, no new dependency). They compare hashes with `timingSafeEqual`, reject before the provider exchange, and always answer with `Set-Cookie: fincheck_oauth_nonce=; Max-Age=0; Path=/auth/oauth; HttpOnly; SameSite=Lax`.
3. The link flow keeps `kind: 'oauth_link_state'`, `state.userId === activeUserId`, `AuthGuard` protection (no `@SetPublic()` on `OAuthLinkController`) and the query-free redirect `/oauth/callback/:provider/link`. The only addition is `nonceHash`.
4. The frontend sends `withCredentials: true` on exactly the four OAuth calls (`startOAuth`, `completeOAuth`, `startOAuthLink`, `completeOAuthLink`). CORS already runs with `credentials: true` and an exact-origin allowlist (PR 1.1).

### D. OAuth link flow (authenticated)

`POST /auth/oauth/:provider/link/callback` **no longer requires** `verifiedEmail`. The provider email is not used for identity in the link flow (`sub` only, user-bound state, the user is authenticated). This keeps the Door 4 recovery path ("sign in, then connect") working for personal Microsoft accounts whose token lacks `xms_edov`. The `409` on an identity owned by another user is unchanged.

### E. Microsoft identity (H1)

1. Claims come **only** from the `id_token` returned by the token endpoint. The Graph `oidc/userinfo` call is removed. The pure function `parseMicrosoftIdToken(claims, config): OAuthProfile`, exported from `oauth.providers.ts`, does all of the parsing:
   1. Require `sub`, `tid`, `iss`, `aud`, `exp`.
   2. `aud === OAUTH_MICROSOFT_CLIENT_ID`.
   3. `iss === https://login.microsoftonline.com/${tid}/v2.0`.
   4. `exp * 1000 > now`.
   5. `tid` is in the allowed set (below). Any failure throws, and the callback returns `503 'Could not verify microsoft sign-in.'` (existing mapping).
   6. `verifiedEmail = (typeof claims.email === 'string' && claims.xms_edov === true) ? normalizeEmail(claims.email) : null`. `preferred_username`, `upn`, `unique_name` and `email_verified` are **never** read.
   7. `providerAccountId = sub`, unchanged so existing links keep working.
2. Signature: not checked with JWKS. Per OIDC Core §3.1.3.7, TLS server validation of the token endpoint can replace signature validation for an `id_token` received directly from that endpoint with client authentication. `aud`/`iss`/`tid`/`exp` are still checked. This is recorded in the ADR.
3. Tenant config, keeping the **existing** variable name `OAUTH_MICROSOFT_TENANT`. The brief's `MICROSOFT_OAUTH_TENANT` is not introduced, to avoid breaking deployments.
   - Default changes from `common` to **`consumers`**. Allowed `tid` = `{9188040d-6c67-4c5b-b112-36a304b66dad}` (personal Microsoft accounts).
   - A tenant GUID means allowed `tid` = `{GUID}`.
   - `common` / `organizations` need the new `OAUTH_MICROSOFT_ALLOWED_TENANT_IDS` (comma-separated GUIDs). If it is empty, `isConfigured()` returns `false`: Microsoft disappears from `GET /auth/providers`, start returns `503`, and a startup `warn` is logged. Fail closed.
   - When the allowlist is set alongside a GUID or `consumers`, the allowed set is the intersection.
4. **Personal Microsoft account vs Entra ID behaviour** (documented in the ADR and README):
   - *Entra ID (work/school):* `xms_edov` must be added as an optional ID-token claim in the app registration (Token configuration). Since Microsoft's nOAuth mitigation, `removeUnverifiedEmailClaim` defaults to removing unverified emails for multi-tenant apps. Fincheck still requires `xms_edov === true` and does not rely on that default.
   - *Personal accounts (`tid` 9188040d…):* Microsoft documents MSA emails as owner-verified, but **whether `xms_edov` is emitted for MSA tokens must be checked against the live app registration** (roadmap evidence, check C19). If it is absent, MSA users can still sign in through an existing link and link from Connected accounts, but cannot **create** a new Fincheck account with Microsoft. They see `400 'Verified email is required for social sign-in.'` and can use Google, password or email code instead. This is the deliberate fail-closed choice. A trust-the-consumer-tenant knob is **rejected** (see Landing).
5. Google: `verifiedEmail = user.email_verified === true ? normalizeEmail(user.email) : null`. Requires `sub`. Otherwise unchanged.

### F. Email normalization everywhere (H2)

1. `normalizeEmail(raw: string): string` = `raw.trim().toLowerCase()` lives in `api/src/shared/email.ts`. It is applied at the boundary with `@Transform(({ value }) => typeof value === 'string' ? normalizeEmail(value) : value)` on every DTO `email` field: `SignUpDto`, `SigninDto`, `ForgotPasswordDto`, `ResetPasswordDto`, `OtpRequestDto`, `OtpVerifyDto`, `ReactivateAccountDto` and the new `VerifyEmailDto`. It also runs in `parseMicrosoftIdToken` and in Google `exchangeCode`.
2. Services stop normalizing ad hoc. Every lookup becomes `findUnique({ where: { email } })`, and every `findFirst({ email: { equals, mode: 'insensitive' } })` in `auth.service.ts` and `seed-demo.ts` is removed. One lookup shape remains.
3. The database invariant (Door 1) makes any un-normalized write fail with `23514` instead of creating a case duplicate.

## Impact

| Front | What changes |
| --- | --- |
| Stored data | `users.email_verified_at TIMESTAMP(3) NULL` (`User.emailVerifiedAt`). `CHECK users_email_normalized_chk (email = lower(btrim(email)))`. Existing emails rewritten to normalized form. `token_version + 1` for password users. No new tables: verification codes reuse `email_otp_codes`. |
| Schema tooling | CI (`.github/workflows/pr-gates.yml`, both Postgres jobs) switches `prisma db push --force-reset` → `prisma migrate reset --force --skip-seed`, so the raw-SQL `CHECK` exists in tests. `AGENTS.md` local DB command → `npx prisma migrate deploy` (the local test schema needs a one-time `migrate reset`). Adds a drift proof (C3). |
| Backend auth | `signup` contract change; new `POST /auth/verify-email`; `signin` adds `403 EMAIL_NOT_VERIFIED`; `resetPassword` verifies; `completeOAuth` reorders (link first) and replaces auto-link with `409 OAUTH_ACCOUNT_EXISTS`; `completeOAuthLink` drops the verified-email requirement; both start/callback pairs add nonce cookie binding; DTO email normalization. |
| OAuth providers | `OAuthProfile.email/emailVerified` → `verifiedEmail: string \| null`. Microsoft: `id_token`-only `parseMicrosoftIdToken`, tenant pinning, new `OAUTH_MICROSOFT_ALLOWED_TENANT_IDS`, default tenant `consumers`. |
| Mailer | `PasswordResetMessage.purpose` adds `'verify_email'` (subject `Fincheck email verification code`). |
| Frontend | `signup` service returns `{ verificationRequired: true }`. New `verifyEmail` service. New `EmailVerificationStep` component used by Register (after signup) and Login (on `EMAIL_NOT_VERIFIED`). `OAuthCallback` shows the `OAUTH_ACCOUNT_EXISTS` guidance with a link to `/login`. The four OAuth calls use `withCredentials: true`. |
| Tests | New `api/src/modules/auth/oauth-identity-hardening.spec.ts` (integration), `api/src/modules/auth/microsoft-id-token.spec.ts` (pure unit), `api/src/shared/email-normalization-migration.spec.ts` (temp-schema migration test), frontend `EmailVerificationStep.test.tsx`, an extended `OAuthCallback` test, and a rewritten E2E T3/T6 plus a new CSRF E2E. Existing specs that `prisma.user.create` and then `POST /auth/signin` must set `emailVerifiedAt: new Date()` (`oauth-linking`, `auth.social-otp-rbac`, `auth.recovery`, `account-deletion`, `hardening`, `transactions.integration`, `expense-chat`, `chat-combinations`, `chat-transcription`). Existing auto-link assertions in `auth.social-otp-rbac.spec.ts` ("links verified emails") and the "400 on unverified email" link assertion in `oauth-linking.spec.ts` are **inverted** to the new contract. |
| E2E harness | `api/src/e2e/e2e-server.ts`: profiles use `verifiedEmail`; `OAUTH_MICROSOFT_TENANT=consumers`. |
| Docs | `AGENTS.md` invariants (no auto-link; verification gate; nonce cookie); ADR; README env table (`OAUTH_MICROSOFT_TENANT`, `OAUTH_MICROSOFT_ALLOWED_TENANT_IDS`, `xms_edov` app-registration step); `api/.env.example`; audit report status line for H1/H2/M1. |
| Unchanged on purpose | `AuthGuard` (tokens are never issued to unverified password logins, so no guard change is needed), anti-lockout unlink, OTP/reset/deletion code mechanics, L2 enumeration (`409` on signup), M3 (`setPassword` proof). |

## Relations

```mermaid
erDiagram
    User ||--o{ OAuthAccount : "linked only via explicit link flow or account creation"
    User ||--o{ EmailOtpCode : "sign-in and email-verification codes (shared)"
    User {
        string email "normalized, unique, CHECK lower(btrim)"
        datetime emailVerifiedAt "null = password not yet proven by inbox"
        string password "nullable"
    }
```

One-way constraints:

- `users.email` is always `lower(btrim(email))`, so the existing `users_email_key` unique index is case-insensitive in effect.
- `(provider, providerAccountId)` → at most one `User` (unchanged).
- An `OAuthAccount` row is created **only** by `completeOAuthLink` (authenticated, user-bound state) or together with a brand-new `User` in `completeOAuth`. It is never attached to a pre-existing user by email.

## State machine (`User.emailVerifiedAt`)

```mermaid
stateDiagram-v2
    [*] --> Unverified: POST /auth/signup
    [*] --> Verified: OAuth new-account creation (verifiedEmail)
    [*] --> Unverified: migration backfill (all existing users)
    Unverified --> Verified: POST /auth/verify-email (code + matching password)
    Unverified --> Verified: POST /auth/reset-password success
    Unverified --> Unverified: POST /auth/otp/verify (token issued, no transition)
    Verified --> Verified: any flow (no transition back)
```

Password sign-in is allowed only in `Verified`. Social sign-in through an existing link and email-code sign-in are allowed in both states.

## Surface

| Route | In | Out | Status |
| --- | --- | --- | --- |
| `POST /auth/signup` | `{ name, email, password }` | `{ verificationRequired: true }` (**no `accessToken`**) | `201` created + code issued, `400` validation, `409` email in use, `429` rate limit |
| `POST /auth/verify-email` (new, public) | `{ email, code, password }` | `{ accessToken }` | `200` verified, `400` invalid/expired code or wrong password, `403` `ACCOUNT_PENDING_DELETION` (purge expired), `429` rate limit |
| `POST /auth/signin` | `{ email, password }` | `{ accessToken }` | `200`, `401` bad credentials, `403` `EMAIL_NOT_VERIFIED` (correct password only), `403` `ACCOUNT_PENDING_DELETION`, `429` |
| `POST /auth/reset-password` | unchanged | unchanged | unchanged; on `200` also sets `emailVerifiedAt` |
| `POST /auth/otp/request`, `/auth/otp/verify`, `/auth/reactivate`, `/auth/forgot-password` | unchanged (email normalized by DTO) | unchanged | unchanged |
| `GET /auth/oauth/:provider/start` | `:provider`, `redirectUri` | `{ authorizationUrl }` + `Set-Cookie fincheck_oauth_nonce` | `200`, `400` unknown provider/redirect, `503` unconfigured (incl. `common` without allowlist) |
| `POST /auth/oauth/:provider/callback` | `{ code, state, redirectUri }` + `Cookie fincheck_oauth_nonce` | `{ accessToken }` + cookie cleared | `200` existing link or new account, `400` bad state / missing or mismatched nonce / no verified email for new account, `409` `OAUTH_ACCOUNT_EXISTS`, `503` exchange/claims failure |
| `GET /auth/oauth/:provider/link/start` | Bearer, `:provider`, `redirectUri` | `{ authorizationUrl }` + `Set-Cookie fincheck_oauth_nonce` | `200`, `400`, `401`, `503` |
| `POST /auth/oauth/:provider/link/callback` | Bearer, `{ code, state, redirectUri }` + cookie | `{ linked, provider }` + cookie cleared | `200` linked/already linked, `400` bad state / other user's state / nonce, `401`, `409` identity owned by another user, `503` |

Error bodies keep Nest's shape `{ statusCode, message, error }` and add `code` for the two machine-readable cases (`EMAIL_NOT_VERIFIED`, `OAUTH_ACCOUNT_EXISTS`), matching the existing `ACCOUNT_PENDING_DELETION` pattern.

## Landing

| One-way door | Literal shape | Alternative rejected |
| --- | --- | --- |
| 1. Normalized email storage | Migration `2026122920xxxx_email_normalization_and_verification`, in order: (a) `DO $$ … IF EXISTS (SELECT 1 FROM users GROUP BY lower(btrim(email)) HAVING count(*) > 1) THEN RAISE EXCEPTION 'users.email has case-insensitive duplicates; resolve before migrating' …$$`; (b) `UPDATE users SET email = lower(btrim(email)) WHERE email <> lower(btrim(email))`; (c) `ADD CONSTRAINT users_email_normalized_chk CHECK (email = lower(btrim(email)))`. Original casing is lost. | `citext` column: needs `CREATE EXTENSION` and the `postgresqlExtensions` preview feature, and breaks when dev (`public`) and test (`expense_chat_test`) schemas share one database. Expression index `UNIQUE (lower(email))`: Prisma Migrate cannot represent it and may emit `DROP INDEX` on the next `migrate dev`. A separate `email_normalized` column duplicates state. Silent merge of duplicates: destroys data; the migration fails closed instead. |
| 2. Verification semantics & backfill | `email_verified_at` added NULL for **all** existing users; `UPDATE users SET token_version = token_version + 1 WHERE password IS NOT NULL`. `emailVerifiedAt` asserts that the current password was set or confirmed by the inbox owner. It moves to non-null only through verify-email (code **and** password), reset-password, or OAuth new-account creation. | Grandfathering everyone as verified would leave pre-hijacked accounts (attacker password + victim data) usable with the attacker's password. OTP sign-in marking the account verified would promote an attacker-chosen password to trusted (T2). Clearing the password on OTP sign-in would surprise legitimate legacy users. |
| 3. Signup / verify API contract | `POST /auth/signup` → `201 { verificationRequired: true }` with no token; new `POST /auth/verify-email { email, code, password }` → `{ accessToken }`; `POST /auth/signin` → `403 { code: 'EMAIL_NOT_VERIFIED' }`. Codes share `email_otp_codes`. | Magic-link token table (new table, URL handling, more surface). Separate `purpose` column on codes: any inbox code proves the same fact. Code-only verification without password: lets a re-signup race promote an attacker's password. |
| 4. No OAuth auto-link | `completeOAuth` never creates an `OAuthAccount` for a pre-existing user. Email match → `409 { code: 'OAUTH_ACCOUNT_EXISTS' }`. Linking only through `/auth/oauth/:provider/link/*`. Existing link rows are kept. | Auto-link when both sides are verified: one IdP claim bug (H1) is again a full takeover. Auto-link that clears the password and bumps `tokenVersion`: destroys a legitimate user's credential on a provider-asserted email. |
| 5. Microsoft identity contract | `OAuthProfile.verifiedEmail: string \| null`; Microsoft verified ⇔ `id_token.xms_edov === true`; no `preferred_username`; `aud`/`iss`/`tid`/`exp` checked; `providerAccountId` stays `sub`; `OAUTH_MICROSOFT_TENANT` default `consumers`; `common`/`organizations` need `OAUTH_MICROSOFT_ALLOWED_TENANT_IDS` or the provider is disabled. | Switching the key to `oid`+`tid`: needs a migration of existing `oauth_accounts` and is not needed for a single-app pairwise `sub`. An `OAUTH_MICROSOFT_TRUST_CONSUMER_EMAIL` knob: trusts an email without a claim that says so. Keeping the `common` default: accepts every tenant. |
| 6. Browser-bound state | Cookie `fincheck_oauth_nonce`, HttpOnly, `SameSite=Lax`, `Path=/auth/oauth`, `Max-Age=600`, `Secure` on TLS; `state.nonceHash = sha256(nonce)`; one cookie per browser (a newer start replaces it). **Deployment requirement: frontend and API must be same-site** (same registrable domain; ports do not matter). PR 1.2 assumes the same. | `sessionStorage` nonce (audit's interim option): works cross-site but is readable by XSS and diverges from PR 1.2's cookie model. A cookie per flow (`fincheck_oauth_nonce_<jti>`): supports parallel tabs but accumulates cookies; not worth it. `SameSite=Strict`: no gain for a same-site XHR, and riskier across browser nuances. |

- Everything else (copy, log fields, frontend layout) is reversible.

## Migration & rollout

1. Pre-deploy: run `SELECT lower(btrim(email)), count(*) FROM users GROUP BY 1 HAVING count(*) > 1;` against production. If it returns rows, resolve them by hand (keep the account with data, rename the other, e.g. `+dup-<id>`) before deploying. Otherwise step (a) aborts the migration and nothing changes.
2. Deploy with `prisma migrate deploy` (README path). One transaction: check → normalize → `CHECK` → column → `tokenVersion` bump.
3. Effect on users: every password user is signed out once. On the next password sign-in they get `EMAIL_NOT_VERIFIED`, a code is mailed, and they verify with code + password. Social-link and email-code users are not affected.
4. App-registration step (Microsoft): add `xms_edov` (and `email`) as optional ID-token claims. Confirm that the supported account types match `OAUTH_MICROSOFT_TENANT`.
5. Deployment topology: frontend and API on the same site. Local `localhost:5173`↔`localhost:5000` and E2E `127.0.0.1:4173`↔`127.0.0.1:5055` already are.

Rollback: code can be reverted. The migration's normalization and `tokenVersion` bump cannot be undone (harmless). The column and `CHECK` can be dropped by a follow-up migration. Restoring auto-link is a security regression and needs a new ADR.

## Out of scope

- L2 enumeration (`409` on signup, synchronous mail) → PR 1.6.
- M3 (`setPassword` without proof; password change does not revoke tokens) → PR 1.2.
- M2/L5 rate-limit store and unlink race → done in 1.1 or in the backlog.
- Email change flow (none exists), merging two existing Fincheck accounts, admin tooling to unlink pre-hijacked rows.
- Audit-log persistence of the new events → PR 1.3 (this PR only adds structured logs).

## Assumptions

- `EmailOtpCode` redemption semantics (latest row, `FOR UPDATE`, 5 attempts, 15 minutes) are sound (audit: Informational) and can be shared by verification.
- Prisma Migrate does not diff `CHECK` constraints, so the raw-SQL constraint does not create drift. Proven by C3.
- Ports do not affect SameSite, so dev and E2E topologies are same-site.
- ASCII emails only in tests. JS `toLowerCase()` and Postgres `lower()` can differ for some non-ASCII characters. Such a write fails closed with `23514` (no duplicate). Recorded as a known edge case.
- **Open (non-blocking, verified live in C19):** whether personal Microsoft account ID tokens carry `xms_edov` once it is configured. The design is safe either way. Only Microsoft-based **new-account creation** for MSA depends on it.

## Observable

| Event | Fields | Redacted |
| --- | --- | --- |
| `signup_verification_requested` | `userId`, `delivered` | email, code |
| `email_verification_delivery_failed` | `userId` | email, code |
| `email_verified` | `userId`, `via` (`verify_email` \| `reset_password`) | code, password |
| `email_verification_rejected` | `elapsedMs` | email, code, password |
| `signin_rejected_unverified` | `userId` | password |
| `oauth_login_completed` | `provider`, `userId`, `createdUser` (replaces `linkedExisting`) | code, `code_verifier`, tokens |
| `oauth_login_rejected_existing_account` | `provider` | email, existing `userId` |
| `oauth_state_rejected` | `provider`, `reason` (`signature` \| `kind` \| `redirect` \| `nonce_missing` \| `nonce_mismatch` \| `user_mismatch`), `flow` (`login` \| `link`) | state, nonce |
| `oauth_microsoft_claims_rejected` | `reason` (`aud` \| `iss` \| `tid` \| `exp` \| `missing_sub`) | raw claims, email |

## Sources

- Code read for this plan: `api/src/modules/auth/{auth.service.ts, auth.controller.ts, oauth.providers.ts, password-reset.mailer.ts, dto/*}`, `api/prisma/schema.prisma` + `migrations/`, `api/src/app.setup.ts`, `api/src/e2e/e2e-server.ts`, `frontend/src/view/pages/{OAuthCallback,Login,Register}`, `frontend/src/app/services/{httpClient.ts, authService/*}`, `frontend/e2e/auth-lifecycle.spec.ts`, `.github/workflows/pr-gates.yml`.
- Prior specs: `.specs/features/oauth-account-linking/`, `.specs/features/auth-social-otp-rbac/`; ADR-0001, ADR-0003.
- Microsoft identity platform: optional claim `xms_edov`, `authenticationBehaviors.removeUnverifiedEmailClaim`, "Migrate away from using email claims for user identification or authorization" (nOAuth guidance), consumer tenant `9188040d-6c67-4c5b-b112-36a304b66dad`.
- OpenID Connect Core 1.0 §3.1.3.7 (ID token validation via direct TLS token response).

## Criteria

### S1: Normalized emails with database-enforced case-insensitive uniqueness (P1)

Every stored email is lowercase and trimmed, and no two users can differ only by email case.

**Acceptance Criteria**

1. **AC 1:** WHEN the migration runs on a `users` table containing mixed-case or padded emails without case-insensitive duplicates, THE SYSTEM SHALL rewrite each email to `lower(btrim(email))`, add `email_verified_at` as NULL for every row, add `users_email_normalized_chk`, and increment `token_version` only for rows with a non-null `password`.
2. **AC 2:** WHEN the migration runs on a `users` table containing two emails equal under `lower(btrim())`, THE SYSTEM SHALL abort with an exception and leave every row unchanged.
3. **AC 3:** WHEN any auth endpoint (`signup`, `signin`, `verify-email`, `forgot-password`, `reset-password`, `otp/request`, `otp/verify`, `reactivate`) receives an email with any casing or surrounding whitespace, THE SYSTEM SHALL resolve it to the single normalized user row. `signup` with a case variant of an existing email SHALL return `409`.
4. **AC 4:** IF a write attempts to store a non-normalized email, THEN THE DATABASE SHALL reject it with SQLSTATE `23514`.
5. **AC 5:** WHEN the migrations are applied to an empty schema, THE SYSTEM SHALL show no Prisma drift between the database and `schema.prisma`.

### S2: Password signups prove inbox ownership before password sign-in (P1)

A password alone never yields a session until the inbox owner has confirmed it.

**Acceptance Criteria**

6. **AC 6:** WHEN `POST /auth/signup` succeeds, THE SYSTEM SHALL return `201 { verificationRequired: true }` without `accessToken`, persist `emailVerifiedAt = null`, and send a 6-digit code with `purpose: 'verify_email'` to the normalized email.
7. **AC 7:** WHEN `POST /auth/signin` receives the correct password for a user with `emailVerifiedAt = null`, THE SYSTEM SHALL return `403` with `code: 'EMAIL_NOT_VERIFIED'` and send no mail. WHEN the password is wrong, THE SYSTEM SHALL return `401` regardless of verification state.
8. **AC 8:** WHEN `POST /auth/verify-email` receives the latest unexpired code **and** the user's current password, THE SYSTEM SHALL consume the code, set `emailVerifiedAt`, and return `200 { accessToken }`. IF the code is valid but the password does not match, THEN THE SYSTEM SHALL return `400`, increment the code's `attempts`, and leave `emailVerifiedAt` null.
9. **AC 9:** WHEN `POST /auth/reset-password` succeeds for an unverified user, THE SYSTEM SHALL set `emailVerifiedAt`. WHEN `POST /auth/otp/verify` succeeds for an unverified user, THE SYSTEM SHALL return a token and leave `emailVerifiedAt` null.
10. **AC 10 (pre-hijack):** WHEN an attacker signs up the victim's email with the attacker's password, and the victim later signs in by email code or resets the password, THE SYSTEM SHALL never return a token to `POST /auth/signin` with the attacker's password.

### S3: Microsoft identity is derived only from verified, tenant-pinned ID-token claims (P1)

**Acceptance Criteria**

11. **AC 11:** WHEN `parseMicrosoftIdToken` receives claims, THE SYSTEM SHALL return `verifiedEmail` equal to the normalized `email` only if `xms_edov === true`, SHALL return `verifiedEmail: null` when `email` is absent or `xms_edov` is absent, false or non-boolean, and SHALL never read `preferred_username`, `upn`, `unique_name` or `email_verified`.
12. **AC 12:** IF `aud`, `iss`, `tid` or `exp` fail validation against the configured client ID and allowed tenant set, THEN THE SYSTEM SHALL reject the profile and the callback SHALL return `503` without touching the database.
13. **AC 13:** WHILE `OAUTH_MICROSOFT_TENANT` is unset, THE SYSTEM SHALL use `consumers` in the authorize and token URLs and accept only `tid = 9188040d-6c67-4c5b-b112-36a304b66dad`. WHILE it is `common` or `organizations` with `OAUTH_MICROSOFT_ALLOWED_TENANT_IDS` empty, THE SYSTEM SHALL report Microsoft as not configured (`GET /auth/providers` omits it; start returns `503`).

### S4: OAuth sign-in never attaches to a pre-existing account (P1)

**Acceptance Criteria**

14. **AC 14:** WHEN a public OAuth callback carries a `(provider, providerAccountId)` with no link and a `verifiedEmail` equal to an existing user's email (verified or unverified, any original casing), THE SYSTEM SHALL return `409` with `code: 'OAUTH_ACCOUNT_EXISTS'`, create no `OAuthAccount`, and leave that user's `password` and `tokenVersion` unchanged.
15. **AC 15:** WHEN a public OAuth callback carries a linked `(provider, providerAccountId)`, THE SYSTEM SHALL sign in the linked user even if `verifiedEmail` is null. WHEN it carries an unlinked identity with `verifiedEmail = null`, THE SYSTEM SHALL return `400`. WHEN it carries an unlinked identity with a new verified email, THE SYSTEM SHALL create the user with `password = null`, `emailVerifiedAt` set, and the link.
16. **AC 16:** WHEN an authenticated user completes `POST /auth/oauth/:provider/link/callback` with a valid user-bound state and nonce, THE SYSTEM SHALL link the identity even if `verifiedEmail` is null, and SHALL still return `409` for an identity linked to another user.

### S5: OAuth state is bound to the starting browser (P1)

**Acceptance Criteria**

17. **AC 17:** WHEN either start route issues an authorization URL, THE SYSTEM SHALL set `fincheck_oauth_nonce` with `HttpOnly`, `SameSite=Lax`, `Path=/auth/oauth`, `Max-Age=600` (plus `Secure` on TLS) and embed `sha256(nonce)` as `state.nonceHash`.
18. **AC 18:** IF a login or link callback arrives without the nonce cookie, or with a cookie whose hash differs from `state.nonceHash`, THEN THE SYSTEM SHALL return `400 'Invalid or expired OAuth state.'` (link: `'Invalid or expired OAuth link state.'`) without calling the provider's code exchange. Every callback response SHALL clear the cookie.
19. **AC 19:** WHILE the link flow runs, THE SYSTEM SHALL keep requiring `kind: 'oauth_link_state'`, `state.userId === activeUserId`, `AuthGuard` authentication and the query-free redirect `/oauth/callback/:provider/link`.

### S6: Frontend verification step, OAuth guidance and credentialed OAuth calls (P2)

**Acceptance Criteria**

20. **AC 20:** WHEN signup returns `verificationRequired`, or signin returns `EMAIL_NOT_VERIFIED`, THE FRONTEND SHALL show `EmailVerificationStep`. On signin it SHALL first call `POST /auth/otp/request`. It SHALL submit `POST /auth/verify-email` with email, code and the in-memory password, sign in with the returned token, and offer **Resend code** through `POST /auth/otp/request`. It SHALL never write the password to storage or router state.
21. **AC 21:** WHEN `POST /auth/oauth/:provider/callback` returns `409 OAUTH_ACCOUNT_EXISTS`, THE `OAuthCallback` page SHALL render the guidance message and a link back to sign in. The four OAuth service calls SHALL send `withCredentials: true`.
22. **AC 22 (E2E):** WHEN a callback URL produced by one browser context is opened in another context, THE SYSTEM SHALL show **Sign-in failed** and leave the second context signed out. WHEN Microsoft sign-in matches an existing email, the user SHALL see the guidance, sign in by email code, connect Microsoft from **Connected accounts**, and subsequently sign in with Microsoft into the same account.

## Build sequence

S1 → S2 → S3 → S4 → S5 → S6. Each slice ends green on `npm --prefix api test` (and the frontend gates for S6) before the next starts. S3 and S4 change the shared `OAuthProfile` type, so the E2E harness and fake adapters are updated in S3.

## Verification hand-off

- Builder: Gemini Neon (`medium`). It writes `verification.md` with every check's proof output, the C19 live Microsoft evidence (decoded claim names only, no tokens or emails), and the `test:e2e:record` video.
- Verifier: Codex GPT-6.2 Sol (`medium`). It reruns `checks.md` and runs a scoped `security-audit` over `api/src/modules/auth/` and the OAuth frontend pages against T1–T5.
