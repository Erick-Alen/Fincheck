# Append-only Audit Log (PR 1.3)

Profile: light
Findings: Audit trail follow-up for `H1`, `H2`, `M3` in [`docs/security/2026-12-28-baseline-audit.md`](../../../docs/security/2026-12-28-baseline-audit.md)
Roadmap row: **1.3** in [`docs/roadmap.md`](../../../docs/roadmap.md)
Companion ADR: `docs/adr/0007-append-only-audit-log.md`

## Problem

After PR 1.1, PR 1.1b, and PR 1.2, security-critical events (sign-in, email verification, refresh rotation, reuse detection, OAuth login/linking/unlinking, password changes, data export, account deletion/reactivation, and financial mutations) are emitted only to ephemeral stdout logs. There is no durable, tamper-resistant audit trail in PostgreSQL for forensic investigation or user-facing security activity review.

When this ships:

- PostgreSQL stores an append-only `audit_logs` table enforced at **both** the application layer (`AuditLogService` exposes only `record` and `listForUser`) and the database layer (PostgreSQL `BEFORE UPDATE OR DELETE` trigger rejects direct mutations while allowing `ON DELETE SET NULL` when a `users` row is purged).
- Every audit entry is strictly **PII-free and secret-free**: raw emails, passwords, tokens, OTP/reset/deletion codes, and raw client IPs are never persisted; client IPs are stored only as keyed HMAC-SHA256 digests (`ip_hash`), `user_agent` is sanitized and truncated, and `metadata` is filtered through a strict key allowlist plus value redaction.
- Key authentication, session, OAuth, account lifecycle, and financial mutation events are recorded—atomically inside the caller's Prisma transaction (`tx`) when state-changing, or best-effort without breaking primary flows on non-transactional / failure paths.
- Authenticated users (including accounts in the 30-day deletion grace period) can inspect their own paginated security activity via `GET /users/me/audit-logs`.

## Schema & Immutability

```prisma
enum AuditOutcome {
  SUCCESS
  FAILURE

  @@map("audit_outcome")
}

model AuditLog {
  id           String       @id @default(uuid()) @db.Uuid
  userId       String?      @map("user_id") @db.Uuid
  action       String
  outcome      AuditOutcome
  resourceType String?      @map("resource_type")
  resourceId   String?      @map("resource_id")
  ipHash       String?      @map("ip_hash")
  userAgent    String?      @map("user_agent")
  metadata     Json?
  createdAt    DateTime     @default(now()) @map("created_at")

  user User? @relation(fields: [userId], references: [id], onDelete: SetNull)

  @@index([userId, createdAt])
  @@index([action, createdAt])
  @@index([createdAt])
  @@map("audit_logs")
}
```

### Append-only database trigger

`trg_audit_logs_append_only` (`BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW`) executes `prevent_audit_log_mutation()`:

- Rejects **all** `DELETE` statements with `ERRCODE = '55000'`.
- Rejects **all** direct `UPDATE` statements (including `UPDATE audit_logs SET user_id = NULL`).
- Permits `UPDATE` **only** when triggered internally by PostgreSQL's `ON DELETE SET NULL` foreign-key referential integrity action (`pg_trigger_depth() > 1`) **and** `OLD.user_id IS NOT NULL`, `NEW.user_id IS NULL`, and every other column is unchanged (`IS NOT DISTINCT FROM`). This guarantees audit trails survive account purge without exposing a mutation loophole.

## Redaction & No-PII Rules

1. **IP hashing (`ip_hash`):** `HMAC-SHA256(key = AUDIT_LOG_HMAC_SECRET || JWT_SECRET, data = 'fincheck-audit-ip:v1:' + ip)` (64-char hex). Empty or `'unknown'` IPs store `null`. Raw IPs are never stored.
2. **User-Agent (`user_agent`):** Control characters stripped, whitespace collapsed, email/JWT/IPv4 patterns redacted, truncated to 128 characters.
3. **Metadata allowlist & scrubbing:** Only explicitly allowlisted keys (`via`, `provider`, `createdUser`, `linkedExisting`, `familyId`, `reason`, `route`, `initial`, `sessionsRevokedCount`, `revokedCount`, `tokenVersionBumped`, `accountsCount`, `categoriesCount`, `transactionsCount`, `purgedCount`, `scheduledPurgeAt`, `delivered`, `matched`, `newlyVerified`, `transactionType`, `bankAccountType`) are persisted. All unknown keys (including `email`, `password`, `token`, `code`, `ip`, `cookie`, `authorization`, `name`) are dropped. String values are truncated to 128 chars and scrubbed for email, JWT (`eyJ...`), and raw IPv4 patterns.
4. **User-facing endpoint (`GET /users/me/audit-logs`):** Scoped strictly to `@ActiveUserId()`, paginated (`page` default `1`, `pageSize` default `20`, max `100`), optional `action` filter, ordered newest-first (`createdAt DESC, id DESC`), and returns `{ id, action, outcome, resourceType, resourceId, metadata, createdAt }` (omitting `ipHash` and `userAgent`).

## Event Coverage

- **Auth & Sessions:** `AUTH_SIGNUP`, `AUTH_SIGNIN_SUCCESS`, `AUTH_SIGNIN_FAILED`, `AUTH_EMAIL_VERIFIED`, `AUTH_PASSWORD_RESET_REQUESTED`, `AUTH_PASSWORD_RESET_COMPLETED`, `AUTH_PASSWORD_RESET_FAILED`, `AUTH_OAUTH_LOGIN_COMPLETED`, `AUTH_OAUTH_LOGIN_FAILED`, `AUTH_OAUTH_LINKED`, `AUTH_OAUTH_UNLINKED`, `AUTH_OTP_REQUESTED`, `AUTH_OTP_VERIFIED`, `AUTH_OTP_FAILED`, `AUTH_REFRESH_ROTATED`, `AUTH_REFRESH_REUSE_DETECTED`, `AUTH_REFRESH_FAILED`, `AUTH_SIGNOUT`, `AUTH_CSRF_REJECTED`.
- **Account Lifecycle:** `USER_PASSWORD_CHANGED`, `USER_PASSWORD_CHANGE_FAILED`, `USER_DELETION_REQUESTED`, `USER_DELETION_CONFIRMED`, `USER_ACCOUNT_REACTIVATED`, `USER_ACCOUNT_PURGED`, `USER_DATA_EXPORTED`.
- **Financial Mutations:** `TRANSACTION_CREATED`, `TRANSACTION_UPDATED`, `TRANSACTION_DELETED`, `BANK_ACCOUNT_CREATED`, `BANK_ACCOUNT_UPDATED`, `BANK_ACCOUNT_DELETED`.

## Landing (One-way Doors)

| One-way door | Literal shape | Alternative rejected |
| --- | --- | --- |
| 1. `audit_logs` append-only table & trigger | `audit_logs` with `user_id` FK `ON DELETE SET NULL` + `BEFORE UPDATE OR DELETE` trigger allowing only `pg_trigger_depth() > 1` `user_id -> NULL` FK anonymization. `action` stored as `TEXT` (typed in TS); `outcome` as PostgreSQL enum `audit_outcome` (`SUCCESS`, `FAILURE`). | Application-only immutability: fails under SQL bug or compromised query. Unconditional `BEFORE UPDATE` with `ON DELETE SET NULL`: breaks `DELETE FROM users` during account purge. PostgreSQL enum for `action`: requires `ALTER TYPE` migrations for every future domain event. |
| 2. Keyed HMAC-SHA256 `ip_hash` + strict metadata allowlist | `HMAC-SHA256(AUDIT_LOG_HMAC_SECRET \|\| JWT_SECRET, 'fincheck-audit-ip:v1:' + ip)` + allowlisted primitive metadata keys + regex scrubbing of string values. | Storing raw IPs or denylist-only metadata redaction: raw IPs are PII under GDPR/LGPD; denylists silently leak newly added sensitive fields. |

## Acceptance Criteria (EARS)

1. **AC 1 (Schema & Drift):** WHEN Prisma migrations are applied to an empty schema, THE DATABASE SHALL contain `audit_logs` with `audit_outcome` enum, nullable `user_id` FK (`ON DELETE SET NULL`), indexes on `(user_id, created_at)`, `(action, created_at)`, and `(created_at)`, and `trg_audit_logs_append_only`, with zero Prisma schema drift.
2. **AC 2 (Append-only Enforcement):** WHEN any SQL client executes `UPDATE` (including `SET user_id = NULL`) or `DELETE` directly against `audit_logs`, POSTGRESQL SHALL reject the statement with an error; AND WHEN a `users` row is deleted (purged), THE DATABASE SHALL succeed and retain the associated `audit_logs` row with `user_id = NULL`.
3. **AC 3 (No PII / No Secrets):** WHEN auth, user, or financial events are recorded (including when sensitive keys such as `email`, `password`, `token`, `code`, or raw IPs are passed to `AuditLogService.record`), THE DATABASE SHALL persist zero raw emails, passwords, tokens, OTP/reset codes, or raw IP addresses in any column of `audit_logs`.
4. **AC 4 (Event Coverage & Atomicity):** WHEN a user signs up, verifies email, signs in (success and failure), rotates or replays a refresh token, signs out, links/unlinks OAuth, changes password, exports data, requests/confirms deletion, reactivates, or creates/updates/deletes a bank account or transaction, THE API SHALL persist the corresponding `audit_logs` row (atomically inside the DB transaction where applicable, and without breaking primary flows on best-effort writes).
5. **AC 5 (User Activity Endpoint & Grace Period):** WHEN an authenticated user calls `GET /users/me/audit-logs?page=1&pageSize=10`, THE API SHALL return only that user's paginated audit entries ordered newest-first without exposing `ipHash` or secrets, AND SHALL remain accessible (`200`) during the 30-day account-deletion grace period.
