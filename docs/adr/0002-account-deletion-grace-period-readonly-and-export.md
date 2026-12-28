# ADR-0002: Account deletion 30-day grace period, read-only access, and JSON export

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

Deleting a personal finance account permanently on the first click risks accidental data loss and violates data-portability expectations. At the same time, if a user confirms deletion, all existing sessions must be revoked immediately, while still allowing the user to inspect past records or export their financial history during the recovery window before permanent purge.

## Decision

Implement a two-stage deletion lifecycle in `UsersService`, `AuthService`, and `AuthGuard`:

1. **Data portability (`GET /users/me/export`):** returns the caller's profile, bank accounts, categories, and transactions as JSON (`fincheck-export.json`), excluding password hashes and security tokens.
2. **Email-confirmed soft delete (`POST /users/me/delete/request` + `POST /users/me/delete/confirm`):** issues a hashed 6-digit confirmation code, requires typing `DELETE`, sets `deletedAt = now` and `scheduledPurgeAt = now + 30 days`, and increments `tokenVersion` inside a transaction so all prior JWT sessions become invalid (`401`).
3. **Read-only mode during the 30-day grace period:** new logins within the 30-day window succeed in read-only mode. `AuthGuard` (after validating `tokenVersion` and `passwordChangedAt`) permits `GET`/`HEAD`/`OPTIONS` requests (including `/users/me/export` and `/transactions`) and blocks all mutating requests with `403 Forbidden` (`ACCOUNT_PENDING_DELETION`). The dashboard displays `PendingDeletionBanner` with **Export my data**, intentionally omitting a one-click UI reactivate button to prevent casual deletion toggling.
4. **Controlled reactivation & scheduled purge:** reactivation requires an email OTP code (`POST /auth/reactivate`), and `UsersService.purgeExpiredDeletedAccounts` permanently deletes accounts past `scheduledPurgeAt` via cascade.

## Alternatives Considered

- **Immediate hard delete:** irreversible and prevents users from exporting forgotten records.
- **Total sign-in lockout during grace period:** prevents users who just deleted their account from reviewing last transactions or downloading a backup during the 30-day window.

## Consequences

- Prior sessions are immediately invalidated on deletion (`401`), while newly authenticated sessions during the 30-day window are strictly read-only (`403` on writes).
- Account reactivation remains gated by email ownership verification (`POST /auth/reactivate`).
