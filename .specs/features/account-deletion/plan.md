# Account deletion and data export

## Problem

Fincheck users have no self-service way to export their financial data or delete their account. Supporting email-only, password, and OAuth-only (`password: null`) accounts requires an email-verified deletion challenge, a 30-day grace period for data recovery or reactivation, immediate session revocation, and permanent cascade purge after the deadline.

When this ships, an authenticated user can export their account data (`JSON`), request a 6-digit email verification code, confirm account deletion with `DELETE` to enter a 30-day grace period that revokes all active tokens, reactivate via email code before the deadline, or have the account permanently purged after 30 days.

## Flow

Reuses `UsersController` (exists), `AuthGuard` (exists), `AuthService` (exists), `PasswordResetMailer` (exists), `UserMenu` (exists), and `Modal` (exists).

1. From `UserMenu` (exists), the user opens **Delete account** (`DeleteAccountModal`) and can click **Export my data** (`GET /users/me/export`) to download their profile, bank accounts, categories, and transactions before deleting.
2. Clicking **Send verification code** calls `POST /users/me/delete/request`, which rate-limits, stores a SHA-256 hashed 6-digit `AccountDeletionCode` (door 1, 15-minute TTL), supersedes prior active codes, and emails the code via `PasswordResetMailer` (exists).
3. The user enters the 6-digit `code` and types `DELETE` into `confirmation` (`POST /users/me/delete/confirm`). `UsersService` (exists) locks the active `AccountDeletionCode` (`FOR UPDATE`), verifies the digest and 5-attempt limit, sets `deletedAt = now` and `scheduledPurgeAt = now + 30 days`, increments `tokenVersion` to revoke all active sessions, and returns `{ scheduledPurgeAt }`.
4. While `deletedAt !== null`, `AuthGuard` (exists) rejects normal API tokens (`401`), and `AuthService` (exists) blocks sign-in with `403` (`ACCOUNT_PENDING_DELETION`) until the user reactivates via `POST /auth/reactivate` (using an `EmailOtpCode` from `POST /auth/otp/request` before `scheduledPurgeAt`).
5. After `scheduledPurgeAt <= now`, `purgeExpiredDeletedAccounts()` permanently deletes expired `User` rows (`ON DELETE CASCADE`).
6. out: `DeleteAccountModal` calls `signOut()` and navigates to `/login`.

## Impact

| Front | What changes |
| --- | --- |
| Account menu & modal | Adds **Delete account** item in `UserMenu` opening `DeleteAccountModal` with **Export my data**, email code request, and `DELETE` confirmation; `Login` surfaces `ACCOUNT_PENDING_DELETION` reactivation prompt. |
| Domain | New term: `AccountDeletionCode` — a single-use, 15-minute, 6-digit email challenge scoped to one `User` (5 attempts) required to schedule account deletion. |
| Stored data | Adds `deleted_at` and `scheduled_purge_at` on `users`, plus `account_deletion_codes` (`ON DELETE CASCADE`). |
| Backend users & auth | Adds `GET /users/me/export`, `POST /users/me/delete/request`, `POST /users/me/delete/confirm`, `POST /auth/reactivate`, `AuthGuard` soft-delete rejection, and `purgeExpiredDeletedAccounts()`. |

## Relations

```mermaid
erDiagram
    User ||--o{ AccountDeletionCode : "requests - cascade delete, door 1"
```

One-way constraints: each `AccountDeletionCode` belongs to one `User` with at most one active unconsumed challenge per `User` (door 1); deleting a `User` cascades to all child records.

## Surface

| Route | In | Out | Status |
| --- | --- | --- | --- |
| `GET /users/me/export` | Bearer JWT | `{ exportedAt, user, bankAccounts, categories, transactions }` | `200` exported, `401` unauthenticated |
| `POST /users/me/delete/request` | Bearer JWT | `{ message }` | `200` code sent, `401` unauthenticated, `429` rate limited, `503` mailer error |
| `POST /users/me/delete/confirm` | Bearer JWT, `{ code, confirmation }` | `{ message, scheduledPurgeAt }` | `200` scheduled, `400` invalid code/confirmation, `401` unauthenticated |
| `POST /auth/reactivate` | `{ email, code }` | `{ accessToken }` | `200` reactivated, `400` invalid/expired code or not pending deletion |

## Landing

| One-way door | Literal shape | Alternative rejected |
| --- | --- | --- |
| 1. Email-verified deletion challenge (`AccountDeletionCode`) | `account_deletion_codes` stores SHA-256 hex digest of `${userId}:${code}`, `attempts`, `expires_at`, `consumed_at` (5 attempts, 15-minute TTL) for all account types (password, OAuth, OTP). | Requiring a password locks out OAuth-only (`password: null`) accounts from self-service deletion. |
| 2. 30-day soft-delete grace period (`deleted_at` / `scheduled_purge_at`) | Confirming deletion sets `deleted_at` + `scheduled_purge_at = now + 30d` and bumps `token_version`; expired rows are hard-deleted via `ON DELETE CASCADE` once `scheduled_purge_at <= now`. | Immediate hard deletion gives users zero recovery window if deletion was accidental or compromised. |

- Nothing else in this change is hard to reverse.

## Out of scope

- Asynchronous background worker queues outside the NestJS process (uses a periodic in-process interval and explicit purge method).
- Multi-admin quorum approval for `ADMIN` deletion.

## Assumptions

- `PasswordResetMailer` (`local-outbox` or `smtp`) delivers the 6-digit deletion confirmation code (`purpose: 'delete'`).
- 30-day grace period (`30 * 24 * 60 * 60 * 1000` ms) is the default deadline before permanent purge.
- Open questions: None.

## Observable

| Event | Fields | Redacted |
| --- | --- | --- |
| `account_export_completed` | `userId`, `accountsCount`, `transactionsCount` | Financial amounts, account names, email |
| `account_deletion_requested` | `userId`, `elapsedMs` | Plaintext 6-digit deletion code |
| `account_deletion_scheduled` | `userId`, `scheduledPurgeAt` | Plaintext 6-digit deletion code |
| `account_reactivated` | `userId` | Plaintext OTP code, JWT |
| `account_purged` | `purgedCount` | User emails and personal data |

## Sources

- Existing `UsersController`, `UsersService`, `AuthGuard`, `AuthService`, and `PasswordResetMailer` in `api/src/modules/`.

## Criteria

### S1: Data export and email-verified deletion scheduling (P1)

An authenticated user can export their financial data and schedule account deletion for 30 days using a 6-digit email code and `DELETE` confirmation, revoking all active sessions immediately.

**Acceptance Criteria**

1. **AC 1:** When `GET /users/me/export` is called by an authenticated user, the API SHALL return `{ exportedAt, user, bankAccounts, categories, transactions }` scoped strictly to that `userId` without exposing password hashes.
2. **AC 2:** When `POST /users/me/delete/request` is called, the API SHALL store a SHA-256 hashed 6-digit `AccountDeletionCode` (15-minute TTL, superseding prior active codes) and send it via `PasswordResetMailer` (`503` on mailer error, `429` on rate limit).
3. **AC 3:** When `POST /users/me/delete/confirm` is called with a valid code and `confirmation === 'DELETE'`, the API SHALL set `deletedAt` and `scheduledPurgeAt = now + 30 days`, increment `tokenVersion`, and cause subsequent protected requests with the existing JWT to return `401`.
4. **AC 4:** When `POST /users/me/delete/confirm` receives a wrong code (locking on the 5th failure), expired code, replayed code, or invalid `confirmation`, the API SHALL return `400` and leave `deletedAt` null.

### S2: Grace-period block, reactivation, and permanent purge (P1)

A soft-deleted account cannot access normal routes or sign in normally, can reactivate via email code before `scheduledPurgeAt`, and is permanently cascade-deleted once past the deadline.

**Acceptance Criteria**

5. **AC 5:** While `deletedAt !== null`, `POST /auth/signin` SHALL return `403`, and `POST /auth/reactivate` with a valid email OTP before `scheduledPurgeAt` SHALL clear `deletedAt` and `scheduledPurgeAt` and return `{ accessToken }`.
6. **AC 6:** When `purgeExpiredDeletedAccounts()` runs, `User` rows with `scheduledPurgeAt <= now` SHALL be permanently deleted (`ON DELETE CASCADE`), while non-expired soft-deleted rows remain intact.

### S3: Frontend data export and delete-account modal (P2)

The user menu exposes **Delete account** with one-click data export, email code verification, `DELETE` confirmation, and automatic sign-out on completion.

**Acceptance Criteria**

7. **AC 7:** When the user opens **Delete account** from `UserMenu`, `DeleteAccountModal` SHALL support exporting data (`GET /users/me/export`), requesting a code (`POST /users/me/delete/request`), confirming deletion (`POST /users/me/delete/confirm`), and signing out to `/login`.
