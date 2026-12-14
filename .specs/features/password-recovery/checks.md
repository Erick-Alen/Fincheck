# Password recovery checks

Profile: light
Plan: `.specs/features/password-recovery/plan.md`

14 checks in 2 slices · 2 one-way doors · 0 open, of which 0 block

## Checks

### S1 - Request and complete a 6-digit password reset · 11 files · 28 KB · ~7k

**C1** - Assert `/login` renders an accessible **Forgot password?** link that navigates to `/forgot-password`. (AC 1)
Proof: `npm --prefix frontend test -- PasswordRecovery.test.tsx -t "navigates from login to forgot-password"`

**C2** - Submit a valid email on `/forgot-password`, assert `POST /auth/forgot-password` is called, the neutral confirmation appears, and the router advances to `/reset-password` with the email pre-filled; submit the 6-digit code and new password and assert navigation back to `/login` with the reset confirmation message. (AC 2, AC 5)
Proof: `npm --prefix frontend test -- PasswordRecovery.test.tsx -t "completes the forgot-password and reset-password UI flow"`

**C3** - POST a registered email to `POST /auth/forgot-password` twice. Assert HTTP `200` with the same neutral `message` body as an unregistered email, prior unconsumed `PasswordResetCode` rows for that user have non-null `consumedAt`, one new `PasswordResetCode` row exists with `attempts = 0`, ~15-minute `expiresAt`, and `codeHash` equal to the SHA-256 hex digest of `${userId}:${code}` (never plaintext), and `PasswordResetMailer` was invoked with the 6-digit numeric code. Also delete the `User` in an isolated case and assert `ON DELETE CASCADE` removes its `PasswordResetCode` rows. (AC 2, AC 3)
Proof: `npm --prefix api test -- auth.recovery.spec.ts -t "issues a hashed 6-digit code and invalidates prior active codes"`

**C4** - POST an unregistered but valid email to `POST /auth/forgot-password`. Assert HTTP `200` with the exact same `message` string returned for registered emails, zero `PasswordResetCode` rows created, and zero `PasswordResetMailer` calls. (AC 2, AC 4)
Proof: `npm --prefix api test -- auth.recovery.spec.ts -t "returns identical 200 without persisting or sending for unknown email"`

**C5** - POST a registered email, active 6-digit code, and new 8+ character password to `POST /auth/reset-password`. Assert HTTP `200`, `consumedAt` is populated on the `PasswordResetCode` row, `POST /auth/signin` returns `401` for the old password, and `POST /auth/signin` returns `200` with `accessToken` for the new password. (AC 5, AC 6)
Proof: `npm --prefix api test -- auth.recovery.spec.ts -t "resets the password and rejects the previous password on signin"`

**C6** - Start the Nest application with `PASSWORD_RESET_MAILER=local-outbox` (writing JSONL to a temp outbox path) and with a distinct custom `PasswordResetMailer` provider (`smtp` configuration adapter). Assert each configured mailer handles `POST /auth/forgot-password` while keeping the public HTTP contract identical. (Door 2)
Proof: `npm --prefix api test -- auth.recovery.spec.ts -t "switches reset mailers through startup configuration"`

### S2 - Bound brute-force, replay, expiry, and delivery failures · 7 files · 20 KB · ~5k

**C7** - POST malformed email to `POST /auth/forgot-password`, and POST malformed email, non-6-digit codes (`"12345"`, `"abcdef"`, `"1234567"`), and a 7-character password to `POST /auth/reset-password`. Assert HTTP `400` in every case and unchanged `User.password`. (AC 7)
Proof: `npm --prefix api test -- auth.recovery.spec.ts -t "validates email, 6-digit code format, and password minimum length"`

**C8** - Submit 5 wrong 6-digit codes against an active `PasswordResetCode` on `POST /auth/reset-password`, asserting HTTP `400` and `attempts` incrementing from `1` to `5` with `consumedAt` set on the 5th failure; then submit the genuine 6-digit code on the 6th attempt and assert HTTP `400` and unchanged `User.password`. (AC 8, AC 9)
Proof: `npm --prefix api test -- auth.recovery.spec.ts -t "locks a code after five wrong attempts"`

**C9** - Assert `POST /auth/reset-password` returns HTTP `400` and leaves `User.password` unchanged for an already-consumed code, a code superseded by a newer `forgot-password` request, and a code whose `expiresAt` is past 15 minutes. (AC 9)
Proof: `npm --prefix api test -- auth.recovery.spec.ts -t "rejects replayed, superseded, and expired codes"`

**C10** - Exceed 5 `POST /auth/forgot-password` requests within 15 minutes and assert the 6th returns HTTP `429`; exceed 10 `POST /auth/reset-password` requests within 15 minutes and assert the 11th returns HTTP `429`. (AC 10)
Proof: `npm --prefix api test -- auth.recovery.spec.ts -t "enforces forgot-password and reset-password rate limits"`

**C11** - Simulate a `PasswordResetMailer` failure during `POST /auth/forgot-password`. Assert HTTP `503` and zero unconsumed active `PasswordResetCode` rows remaining for that user. (AC 11)
Proof: `npm --prefix api test -- auth.recovery.spec.ts -t "rolls back or consumes the code and returns 503 when mailer fails"`

**C12** - Render `/forgot-password` and `/reset-password` with an authenticated token in `localStorage` and assert `AuthGuard` redirects both routes to `/` (Dashboard), and assert UI error messages render on `400`, `429`, and `503` responses when signed out. (AC 7, AC 10, AC 11, AC 12)
Proof: `npm --prefix frontend test -- PasswordRecovery.test.tsx -t "redirects authenticated users and surfaces recovery errors"`

**C13** - Fire two concurrent `POST /auth/reset-password` requests with the same valid 6-digit code and distinct new passwords. Assert exactly one succeeds (`200`) and the concurrent replay fails (`400`), leaving `User.password` matching the single winning request. (Door 1)
Proof: `npm --prefix api test -- auth.recovery.spec.ts -t "serializes concurrent consumption of the same reset code"`

**C14** - Capture Nest logger output across successful and failed `forgot-password` and `reset-password` calls and assert neither the plaintext 6-digit code nor the submitted password appears in any log entry. (AC 13)
Proof: `npm --prefix api test -- auth.recovery.spec.ts -t "omits plaintext reset codes and passwords from logs"`

## Coverage

| Set (size) | Member -> proof | Unproven |
| --- | --- | --- |
| `POST /auth/forgot-password` statuses (4) | `200` C3 · `400` C7 · `429` C10 · `503` C11 | - |
| `POST /auth/reset-password` statuses (3) | `200` C5 · `400` C7 · `429` C10 | - |
| Landing doors (2) | hashed 6-digit challenge storage C3 · pluggable reset mailer C6 | - |
| Relations constraints (2) | cascade delete on User removal C3 · single active challenge per User C3 | - |
| Invalid code states (4) | wrong attempt 1..5 C8 · exhausted on 6th C8 · replayed C9 · superseded & expired C9 | - |
| Public recovery screens (3) | `/login` link C1 · `/forgot-password` C2, C12 · `/reset-password` C2, C12 | - |

## Swept

- validation: C7
- failure modes: C8, C9, C11, C12
- idempotency: C3, C9, C13 (single-use consumption; retrying a used code returns 400 without re-applying)
- authorization: C4, C10, C12 (`@SetPublic()` routes with enumeration-safe responses, rate limits, and `AuthGuard` public redirect)
- concurrency: C13 (`FOR UPDATE` row lock prevents concurrent double-consumption of a reset code)
- data lifecycle: C3, C9 (15-minute `expiresAt`, superseding prior active rows, and `ON DELETE CASCADE` from `users`)
- dependency failure: C11 (`PasswordResetMailer` error cleans up the challenge and returns `503`)
- state transitions: C2, C3, C5, C8, C9 (active -> attempts 1..5 -> consumed/expired -> password updated)
- observability: C14 (plaintext codes and passwords never appear in logs)

## Handoff

- Existing files touched total `15,027` bytes (~3.8k tokens at 4 bytes/token). Reserve ~40,000 bytes (~10k tokens) for `auth.recovery.spec.ts`, `PasswordRecovery.test.tsx`, Prisma migration, mailer adapters, and auth screens. Combined estimate is ~14k tokens, well under the 150k budget — one builder, no ask.
