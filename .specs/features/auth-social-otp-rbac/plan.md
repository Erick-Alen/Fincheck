# Social OAuth, Email OTP, and RBAC

## Problem

Fincheck currently supports only email-and-password authentication and treats every authenticated `User` identically without roles. Users cannot sign in with Google or Microsoft (Azure / Entra ID) accounts or use a passwordless 6-digit email code, and controllers have no declarative role-based access control (`RBAC`) mechanism.

When this ships, users can sign in with **Google**, **Microsoft (Azure)**, or a **6-digit email OTP** alongside password login, `AuthModule` can add future OAuth 2.0 providers without schema changes, and protected routes can enforce `UserRole` (`USER`, `ADMIN`) declaratively.

## Flow

Reuses `AuthController` (exists), `AuthService` (exists), `AuthGuard` (exists), `PasswordResetMailer` (exists), `defaultCategories` (exists), and `AuthLayout` (exists).

1. `Login` (exists) queries `GET /auth/providers` on `AuthController` (exists) to learn which OAuth providers are configured (`google`, `microsoft`) and whether `emailOtp` is enabled.
2. For **OAuth 2.0 (`google` or `microsoft`)**, the browser requests `GET /auth/oauth/:provider/start`, receives a PKCE `S256` authorization URL with an HMAC-signed `state` token, and redirects the user to Google or Microsoft.
3. Google or Microsoft redirects back to `/oauth/callback/:provider` on the frontend, which posts `{ code, state }` to `POST /auth/oauth/:provider/callback`. `AuthService` (exists) verifies `state`, exchanges the authorization code via `OAuthProviderAdapter` (door 1), requires `emailVerified === true`, finds or creates the `User` and `OAuthAccount` (door 2) inside one Prisma transaction, and returns `{ accessToken }`.
4. For **Email OTP**, the user switches to **Sign in with email code** on `Login` (exists), submits `email` to `POST /auth/otp/request` (which issues a hashed 6-digit `EmailOtpCode` via `PasswordResetMailer` (exists) for registered users while returning a neutral `200`), and submits `{ email, code }` to `POST /auth/otp/verify` to receive `{ accessToken }`.
5. For **RBAC**, `AuthGuard` (exists) loads `tokenVersion`, `passwordChangedAt`, and `role` (`UserRole`, door 3) from `users`, and `RolesGuard` checks `@Roles(...)` metadata before allowing access (for example on `GET /users/admin/summary`).
6. out: `AuthProvider` stores `accessToken` and navigates to `/` (`Dashboard`).

## Impact

| Front | What changes |
| --- | --- |
| Auth screens | Adds enabled **Continue with Google** / **Continue with Microsoft** buttons and a **Sign in with email code** flow on `/login`, plus `/oauth/callback/:provider` inside `AuthLayout` (`AuthGuard` `isPrivate={false}`). |
| Domain | New terms: `OAuthAccount` (links a `User` to an external `(provider, providerAccountId)`), `EmailOtpCode` (single-use 6-digit passwordless login challenge), and `UserRole` (`USER` \| `ADMIN`). |
| Stored data | Makes `users.password` nullable, adds `users.role` (`UserRole`, default `USER`), adds `oauth_accounts` (`ON DELETE CASCADE`), and adds `email_otp_codes` (`ON DELETE CASCADE`). |
| Backend auth & RBAC | Adds `OAuthProviderRegistry` with `GoogleOAuthAdapter` and `MicrosoftOAuthAdapter`, `EmailOtpCode` request/verify methods on `AuthService`, `@Roles()` decorator, `RolesGuard` registered as `APP_GUARD`, and `GET /users/admin/summary`. |

## Relations

```mermaid
erDiagram
    User ||--o{ OAuthAccount : "links - cascade delete, door 2"
    User ||--o{ EmailOtpCode : "requests - cascade delete"
```

One-way constraints: each `OAuthAccount` belongs to one `User` with unique `(provider, providerAccountId)` (door 2); each `EmailOtpCode` belongs to one `User` with at most one active unconsumed challenge per `User`.

## Surface

| Route | In | Out | Status |
| --- | --- | --- | --- |
| `GET /auth/providers` | — | `{ oauth: ('google' / 'microsoft')[], emailOtp: boolean }` | `200` providers listed |
| `GET /auth/oauth/:provider/start` | `:provider`, `redirectUri` | `{ authorizationUrl }` | `200`, `400` unknown provider, `503` unconfigured |
| `POST /auth/oauth/:provider/callback` | `:provider`, `code`, `state`, `redirectUri` | `{ accessToken }` | `200`, `400` invalid state/unverified email, `503` exchange failed |
| `POST /auth/otp/request` | `email` | `{ message }` neutral acknowledgement | `200`, `400` invalid email, `429` rate limited, `503` mailer error |
| `POST /auth/otp/verify` | `email`, `code` | `{ accessToken }` | `200`, `400` invalid/expired/locked code, `429` rate limited |
| `GET /users/admin/summary` | Bearer JWT (`ADMIN`) | `{ usersCount }` | `200`, `401` unauthenticated, `403` non-admin |

## Landing

| One-way door | Literal shape | Alternative rejected |
| --- | --- | --- |
| 1. Extensible `OAuthProviderAdapter` registry | `OAuthProviderAdapter` defines `{ provider, isConfigured(), buildAuthorizationUrl({ state, codeChallenge, redirectUri }), exchangeCode({ code, codeVerifier, redirectUri }) }`, implemented by `GoogleOAuthAdapter` and `MicrosoftOAuthAdapter`. Adding future providers requires only a new adapter and env vars. | Hardcoding provider `if/else` branches inside `AuthService` couples core auth logic to each vendor's endpoints and payload quirks. |
| 2. Normalized `oauth_accounts` identity table | `oauth_accounts` stores `id`, `user_id`, `provider`, `provider_account_id`, `created_at` with `@@unique([provider, providerAccountId])`, while `users.password` becomes nullable. | Adding `google_id` / `microsoft_id` columns directly on `users` forces a schema migration for every new OAuth provider. |
| 3. `UserRole` enum and global `RolesGuard` | `UserRole` (`USER`, `ADMIN`) stored on `users` (`@default(USER)`), loaded by `AuthGuard` onto `request.userRole`, and enforced globally by `RolesGuard` when `@Roles(...)` metadata is present. | Checking roles ad-hoc inside individual controllers risks missing authorization checks and duplicates guard logic. |

- Nothing else in this change is hard to reverse.

## Out of scope

- GitHub, Apple, Discord, and Meta OAuth providers (deferred until requested; enabled via `OAuthProviderAdapter` without schema changes).
- Admin user-management UI for promoting/demoting `UserRole` or per-user permission matrices beyond `USER` and `ADMIN`.

## Assumptions

- `OAUTH_GOOGLE_CLIENT_ID` / `OAUTH_GOOGLE_CLIENT_SECRET` and `OAUTH_MICROSOFT_CLIENT_ID` / `OAUTH_MICROSOFT_CLIENT_SECRET` (plus optional `OAUTH_MICROSOFT_TENANT`, defaulting to `common`) are configured via environment variables; unconfigured providers stay hidden in the UI.
- Email OTP signs in existing registered accounts using the configured `PasswordResetMailer` (`local-outbox` or `smtp`).
- Open questions: None.

## Observable

| Event | Fields | Redacted |
| --- | --- | --- |
| `oauth_login_completed` | `provider`, `userId`, `linkedExisting` | Authorization code, `code_verifier`, client secret, JWT |
| `otp_requested` | `matched`, `userId` (if matched), `elapsedMs` | Plaintext 6-digit OTP code |
| `otp_verified` | `userId`, `elapsedMs` | Plaintext 6-digit OTP code, JWT |
| `otp_rejected` | `elapsedMs` | Plaintext 6-digit OTP code |

## Sources

- Existing `AuthModule`, `PasswordResetMailer`, and `AuthGuard` in `api/src/modules/auth/`.

## Criteria

### S1: Extensible OAuth 2.0 (Google & Microsoft) with PKCE and verified-email linking (P1)

A user can sign in with Google or Microsoft via PKCE + signed `state`, linking to an existing verified account or provisioning a new passwordless account with default categories.

**Acceptance Criteria**

1. **AC 1:** When `GET /auth/providers` is requested, the API SHALL return only configured OAuth providers (`google`, `microsoft`) plus `emailOtp: true`, and `GET /auth/oauth/:provider/start` SHALL generate a PKCE `S256` URL with an HMAC-signed `state` token (`503` if unconfigured, `400` if unknown provider).
2. **AC 2:** When `POST /auth/oauth/:provider/callback` is called, `AuthService` SHALL validate `state` (provider, signature, expiry), exchange the code via `OAuthProviderAdapter`, reject unverified emails (`400`), link to an existing `User` with the same verified email or create a new `User` (`password: null`) with `defaultCategories`, persist `OAuthAccount`, and return `{ accessToken }`.
3. **AC 3:** When `POST /auth/signin` is called on an OAuth-only account (`password === null`), `AuthService` SHALL return `401` rather than crashing.

### S2: Passwordless Email OTP login (P1)

A registered user can request a 6-digit login code by email and exchange it for a session token within 15 minutes and 5 attempts.

**Acceptance Criteria**

4. **AC 4:** When `POST /auth/otp/request` is called, `AuthService` SHALL rate-limit by email and IP, store only the SHA-256 hash of a 6-digit CSPRNG code in `email_otp_codes` with 15-minute expiry, dispatch via `PasswordResetMailer`, invalidate prior active OTPs, and return identical `200` for registered and unknown emails.
5. **AC 5:** When `POST /auth/otp/verify` is called, `AuthService` SHALL enforce 5 failed attempts (`FOR UPDATE`), expiry, and replay protection, and return `{ accessToken }` on match (`400` otherwise).

### S3: Role-Based Access Control (P1)

Protected routes enforce `UserRole` (`USER`, `ADMIN`) via `@Roles(...)` and `RolesGuard` backed by the live database role in `AuthGuard`.

**Acceptance Criteria**

6. **AC 6:** When `GET /users/admin/summary` is called, the API SHALL return `401` without a token, `403` for a `USER` token, and `200` (`{ usersCount }`) for an `ADMIN` token, reflecting live DB role changes immediately.

### S4: Frontend Social Login and Email OTP UI (P2)

The `/login` screen surfaces configured social providers and an email-code login flow, and `/oauth/callback/:provider` completes OAuth sign-in.

**Acceptance Criteria**

7. **AC 7:** When `Login` mounts, it SHALL render Google/Microsoft buttons when enabled by `GET /auth/providers`, trigger `GET /auth/oauth/:provider/start`, and `/oauth/callback/:provider` SHALL post `{ code, state }` to `POST /auth/oauth/:provider/callback` and sign in.
8. **AC 8:** When the user selects **Sign in with email code** on `Login`, the UI SHALL allow requesting an OTP (`POST /auth/otp/request`) and verifying the 6-digit code (`POST /auth/otp/verify`) to enter the dashboard.
