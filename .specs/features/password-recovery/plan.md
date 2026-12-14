# Password recovery

## Problem

Users who forget their Fincheck password have no self-service way to regain access to their account because `AuthController` exposes only `signin` and `signup`. Regaining access today requires editing the `users` table directly in PostgreSQL.

When this ships, a user on the sign-in screen can request a 6-digit recovery code to their registered email, enter that code together with a new password on desktop or mobile, and sign in with the updated password.

## Flow

Reuses `AuthController` (exists), `AuthService` (exists), `UsersRepository` (exists), `AuthLayout` (exists), and `bcryptjs` cost-12 password hashing in `AuthService` (exists).

1. **Forgot password?** on `Login` (exists) routes to `/forgot-password` inside `AuthLayout` (exists) and posts the email address to `POST /auth/forgot-password` on `AuthController` (exists).
2. `AuthService` (exists) normalizes the email, enforces request rate limits, invalidates any prior active `PasswordResetCode` (door 1) for a matching user, persists a 15-minute `PasswordResetCode` (door 1) storing only the SHA-256 digest of a CSPRNG 6-digit code, dispatches the code through `PasswordResetMailer` (door 2), and returns the same `200` response whether or not the email is registered.
3. The browser advances to `/reset-password` inside `AuthLayout` (exists) with the email pre-filled and submits `email`, the 6-digit `code`, and the new `password` to `POST /auth/reset-password` on `AuthController` (exists).
4. `AuthService` (exists) locks the user's active `PasswordResetCode` (door 1) row in one database transaction, increments the attempt counter, consumes the row on the fifth wrong attempt or on match, updates `User.password` via `UsersRepository` (exists) when the digest matches, and returns `200`.
5. out: `Login` (exists) opens with a confirmation banner so the user signs in with the new password while the old password is rejected.

## Impact

| Front | What changes |
| --- | --- |
| Auth screens | Adds a **Forgot password?** link on `/login` and two public routes (`/forgot-password` and `/reset-password`) inside `AuthLayout` under `AuthGuard` (`isPrivate={false}`). |
| Domain | New term: `PasswordResetCode` — a single-use, 15-minute, 6-digit recovery challenge scoped to one `User` and bounded to 5 verification attempts. |
| Stored data | Adds `password_reset_codes` referencing `users` with `ON DELETE CASCADE`. Existing `users` rows require no backfill. |
| Outbound delivery | Adds `PasswordResetMailer` behind `AuthModule` with `local-outbox` (JSONL file for local desktop/mobile Wi-Fi testing and automated tests) and `smtp` (configured SMTP relay) adapters. |

## Relations

```mermaid
erDiagram
    User ||--o{ PasswordResetCode : "requests - cascade delete, door 1"
```

One-way constraints: each `PasswordResetCode` belongs to one `User` (door 1); issuing a new challenge consumes prior unconsumed rows for that `User` so at most one active challenge exists per `User` (door 1).

## Surface

| Route | In | Out | Status |
| --- | --- | --- | --- |
| `POST /auth/forgot-password` | `email` | `{ "message": "…" }` neutral acknowledgement | `200` accepted, `400` invalid email, `429` rate limited, `503` mailer unavailable |
| `POST /auth/reset-password` | `email`, `code`, `password` | `{ "message": "…" }` completion acknowledgement | `200` password updated, `400` invalid payload or invalid/expired/exhausted code, `429` rate limited |

## Landing

| One-way door | Literal shape | Alternative rejected |
| --- | --- | --- |
| 1. Hashed 6-digit challenge storage | `password_reset_codes` stores `id`, `user_id`, `code_hash` (SHA-256 hex of `${userId}:${code}`), `attempts`, `expires_at`, `consumed_at`, and `created_at`. Plaintext codes never touch PostgreSQL; 5 failed checks or a newer request set `consumed_at`. | Storing plaintext codes leaks live reset credentials on database read access; stateless signed reset URLs cannot enforce a 6-digit code with a server-side 5-attempt counter or work seamlessly across localhost and LAN origins without rewriting host links. |
| 2. Pluggable reset mailer | NestJS injects `PasswordResetMailer` with `sendResetCode({ to, code, expiresInMinutes })`, selected at startup via `PASSWORD_RESET_MAILER` (`local-outbox` writing JSONL to `PASSWORD_RESET_OUTBOX_PATH`, or `smtp` sending via `PASSWORD_RESET_SMTP_*`). | Hardcoding a third-party email SDK blocks offline local and LAN testing and couples `AuthModule` to one external vendor. |

- Nothing else in this change is hard to reverse.

## Criteria

### S1: Request and complete a 6-digit password reset (P1)

A signed-out user requests a 6-digit code from the sign-in flow, resets their password, and signs in with the new credential.

**Acceptance Criteria**

1. WHEN a signed-out user views `/login` THEN the screen SHALL display a **Forgot password?** link navigating to `/forgot-password`.
2. WHEN `/forgot-password` submits a valid email format to `POST /auth/forgot-password` THEN the API SHALL return `200` with the same neutral acknowledgement message whether or not a `User` owns that email, and the UI SHALL navigate to `/reset-password` with that email pre-filled.
3. WHEN `POST /auth/forgot-password` matches an existing `User` THEN the API SHALL invalidate any prior unconsumed `PasswordResetCode` for that `User`, persist one new `PasswordResetCode` expiring in 15 minutes with `attempts` set to `0` and only a SHA-256 digest stored, and invoke `PasswordResetMailer` once with a 6-digit numeric code.
4. WHEN `POST /auth/forgot-password` receives an unregistered but syntactically valid email THEN the API SHALL persist zero `PasswordResetCode` rows and invoke `PasswordResetMailer` zero times while still returning `200`.
5. WHEN `/reset-password` submits a registered `email`, its active 6-digit `code` within 15 minutes, and a new `password` of at least 8 characters to `POST /auth/reset-password` THEN the API SHALL update `User.password` with a bcrypt hash, mark the `PasswordResetCode` consumed, and return `200`, and the UI SHALL navigate to `/login` with a confirmation message.
6. WHEN a password reset succeeds THEN `POST /auth/signin` SHALL return `401` for the previous password and `200` with an `accessToken` for the new password.

**Independent test:** Open `/login`, click **Forgot password?**, submit an existing user's email, read the 6-digit code from the configured outbox/mailer, submit it with a new password on `/reset-password`, verify the old password fails sign-in, and sign in with the new password.

### S2: Bound brute-force, replay, expiry, and delivery failures (P1)

Invalid, expired, replayed, brute-forced, or throttled attempts cannot reset a password or leak account existence.

**Acceptance Criteria**

7. IF `POST /auth/forgot-password` receives a malformed email, or `POST /auth/reset-password` receives a malformed email, a `code` not matching `/^\d{6}$/`, or a `password` shorter than 8 characters THEN the API SHALL return `400` without modifying `User.password`.
8. IF `POST /auth/reset-password` receives a wrong 6-digit code for an active `PasswordResetCode` THEN the API SHALL increment `attempts`, mark the `PasswordResetCode` consumed when `attempts` reaches `5`, leave `User.password` unchanged, and return `400` with a uniform invalid-or-expired-code error.
9. IF `POST /auth/reset-password` receives a code that was already consumed, superseded by a newer `forgot-password` request, expired after 15 minutes, or Exhausted after 5 failed attempts THEN the API SHALL return `400` without updating `User.password`.
10. IF a client exceeds 5 `POST /auth/forgot-password` requests per 15 minutes for the same normalized email or IP, or exceeds 10 `POST /auth/reset-password` requests per 15 minutes for the same normalized email or IP THEN the API SHALL return `429`.
11. IF `PasswordResetMailer` fails or times out during `POST /auth/forgot-password` THEN the API SHALL mark or roll back the newly created `PasswordResetCode` so no undelivered active code remains and SHALL return `503`.
12. WHILE a user is already authenticated, WHEN the browser navigates to `/forgot-password` or `/reset-password` THEN `AuthGuard` SHALL redirect to `/`.
13. The API SHALL omit plaintext 6-digit reset codes and new passwords from application logs across all `forgot-password` and `reset-password` outcomes.

**Independent test:** Request two codes in sequence and verify the first is rejected; submit five wrong codes on the second and verify the sixth attempt with the genuine code is rejected; exceed the rate limit and verify `429`; simulate a mailer failure and verify `503`.

## Out of scope

| Excluded | Why |
| --- | --- |
| Magic-link passwordless login and social OAuth | Recovery restores password sign-in rather than replacing the authentication method. |
| SMS or WhatsApp OTP delivery | Email/outbox delivery covers Fincheck accounts, which identify users solely by email. |
| Automatic revocation of previously issued JWTs on password change | Fincheck uses stateless JWTs today; token revocation lists are a separate session-management feature. |
| Multi-factor authentication | Separate security capability beyond forgotten-password recovery. |

## Assumptions

| Assumption | Chosen default | Rationale | Confirmed? |
| --- | --- | --- | --- |
| Code lifetime and attempt cap | 15-minute TTL and at most 5 verification attempts per issued 6-digit code | A 6-digit space ($10^6$ values) needs strict attempt bounding ($5 / 10^6 = 0.0005\%$ guess chance per code) and a short window. | y |
| Local development delivery | `PASSWORD_RESET_MAILER=local-outbox` writes JSONL entries (`to`, `code`, `expiresAt`) to a local file outside git while `smtp` delivers real emails in configured deployments | Lets the user test the complete 6-digit flow immediately on desktop and Android Wi-Fi without external SMTP credentials, while keeping production SMTP pluggable. | y |
| Post-reset session behavior | Redirect to `/login` after reset instead of auto-signing in | Confirms the user knows and can use the new credential through the standard sign-in path. | n |

**Open questions:** none - all resolved or logged above.

## Observable

| Surface | Decision | Landing |
| --- | --- | --- |
| Screen `/login` | Entry point to recovery | AC 1 (**Forgot password?** link). |
| Screen `/forgot-password` | Empty, loading, success, error, and already-signed-in states | AC 2 (submit & navigate), AC 7 and AC 10–11 (validation, rate-limit, and delivery errors), AC 12 (authenticated redirect). |
| Screen `/reset-password` | Pre-filled email, loading, error, success, and already-signed-in states | AC 2 and AC 5 (pre-filled email and completion redirect), AC 7–10 (validation, wrong/expired code, and rate-limit errors), AC 12 (authenticated redirect). |
| Screen `/forgot-password` and `/reset-password` | Destructive action confirms | n/a - requesting a code does not lock the existing password, and resetting requires proof of possession of the 6-digit code. |
| API `POST /auth/forgot-password` | Response shape, error codes, authorization, and rate limits | AC 2–4, AC 7, and AC 10–11. Public route under `@SetPublic()` using the existing NestJS JSON error envelope. |
| API `POST /auth/reset-password` | Response shape, error codes, authorization, and rate limits | AC 5 and AC 7–10. Public route under `@SetPublic()` using the existing NestJS JSON error envelope. |
| All new `/auth/*` routes | Versioning | n/a - consumed by the Fincheck frontend shipped in the same repository. |

## Sources

- [Existing authentication controller and service](../../../api/src/modules/auth/auth.service.ts) — establishes `bcryptjs` cost-12 password hashing and `@SetPublic()` auth routes.
- [Existing sign-in screen and public router](../../../frontend/src/view/pages/Login/index.tsx) — establishes `AuthLayout` and `AuthGuard` (`isPrivate={false}`) conventions.
