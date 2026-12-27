# Account deletion and data export checks

Profile: light
Plan: `.specs/features/account-deletion/plan.md`

7 checks in 3 slices · 2 one-way doors · 0 open, of which 0 block

## Checks

### S1 - Data export and email-verified deletion scheduling · 7 files · 22 KB · ~5k

**C1** - Call `GET /users/me/export` unauthenticated (`401`) and authenticated (`200`), asserting exported `user`, `bankAccounts`, `categories`, and `transactions` match only the caller and omit `password`. (AC 1)
Proof: `npm --prefix api test -- account-deletion.spec.ts -t "exports only the caller's financial data without password hashes"`

**C2** - Call `POST /users/me/delete/request`, asserting SHA-256 hashed `AccountDeletionCode`, prior code invalidation, `PasswordResetMailer` call, `503` on mailer failure, and `429` rate limit. (AC 2, Door 1)
Proof: `npm --prefix api test -- account-deletion.spec.ts -t "issues hashed 6-digit deletion codes and handles rate limits and mailer errors"`

**C3** - Confirm deletion with `POST /users/me/delete/confirm` (`code` + `confirmation: 'DELETE'`), asserting `200` with `scheduledPurgeAt` ~30 days ahead, `deletedAt` set, `tokenVersion` incremented, and existing JWT rejected (`401` on `GET /users/me`). (AC 3, Door 1, Door 2)
Proof: `npm --prefix api test -- account-deletion.spec.ts -t "schedules deletion for 30 days and revokes active sessions"`

**C4** - Verify `POST /users/me/delete/confirm` returns `400` and leaves `deletedAt` null for wrong confirmation text, 5 wrong code attempts lock, expired code, and replayed code. (AC 4, Door 1)
Proof: `npm --prefix api test -- account-deletion.spec.ts -t "rejects invalid confirmation, 5th wrong attempt, expired, and replayed deletion codes"`

### S2 - Grace-period block, reactivation, and permanent purge · 4 files · 14 KB · ~3k

**C5** - Verify `POST /auth/signin` returns `403` during the grace period, `POST /auth/reactivate` with a valid email OTP clears `deletedAt`/`scheduledPurgeAt` and returns `{ accessToken }` (`200`), and `GET /users/me` succeeds again. (AC 5, Door 2)
Proof: `npm --prefix api test -- account-deletion.spec.ts -t "blocks normal signin during grace period and reactivates via email OTP"`

**C6** - Run `purgeExpiredDeletedAccounts()` with one expired (`scheduledPurgeAt <= now`) and one unexpired (`scheduledPurgeAt > now`) soft-deleted user, asserting the expired user and its cascade rows are deleted while the unexpired user stays intact. (AC 6, Door 2)
Proof: `npm --prefix api test -- account-deletion.spec.ts -t "purges only accounts past their scheduled deletion deadline"`

### S3 - Frontend data export and delete-account modal · 4 files · 15 KB · ~4k

**C7** - Open **Delete account** from `UserMenu`, click **Export my data** (`GET /users/me/export`), request a code (`POST /users/me/delete/request`), enter `code` and `DELETE` (`POST /users/me/delete/confirm`), and assert the user is signed out to `/login`. (AC 7)
Proof: `npm --prefix frontend test -- DeleteAccountModal.test.tsx -t "exports data, confirms account deletion, and signs out"`

## Coverage

| Set (size) | Member -> proof | Unproven |
| --- | --- | --- |
| `GET /users/me/export` statuses (2) | `200` C1, C7 · `401` C1 | - |
| `POST /users/me/delete/request` statuses (4) | `200` C2, C7 · `401` C2 · `429` C2 · `503` C2 | - |
| `POST /users/me/delete/confirm` statuses (3) | `200` C3, C7 · `400` C4 · `401` C3 | - |
| `POST /auth/reactivate` statuses (2) | `200` C5 · `400` C5 | - |
| Landing doors (2) | `AccountDeletionCode` C2, C3, C4 · 30-day soft-delete & purge C3, C5, C6 | - |
| Relations constraints (1) | `AccountDeletionCode` cascade delete & single active challenge C2, C6 | - |

## Swept

- validation: C4 (6-digit code regex, exact `'DELETE'` confirmation)
- failure modes: C2, C4, C5 (mailer 503, 5 wrong attempts lock, expired/replayed code, grace-period 403)
- idempotency: C2, C4 (superseding prior deletion codes; replaying consumed code returns 400)
- authorization: C1, C3, C5 (`AuthGuard` rejects `deletedAt !== null` and bumped `tokenVersion`)
- concurrency: C3, C4 (`FOR UPDATE` row lock on `account_deletion_codes`)
- data lifecycle: C3, C5, C6 (30-day `scheduledPurgeAt`, reactivation clears deadline, `purgeExpiredDeletedAccounts()` cascades)
- dependency failure: C2 (`PasswordResetMailer` failure marks challenge consumed and returns 503)
- state transitions: C3, C5, C6 (active -> pending deletion -> reactivated or permanently purged)
- observability: C2, C3, C5, C6 (structured logs without plaintext codes or financial amounts)
