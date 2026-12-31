# ADR-0007: Append-only Audit Log (`audit_logs`)

- **Status:** Accepted
- **Date:** 2026-12-31
- **Spec:** [`.specs/features/audit-log/plan.md`](../../.specs/features/audit-log/plan.md)
- **Audit context:** Follow-up audit trail for `H1`, `H2`, `M3` in [`docs/security/2026-12-28-baseline-audit.md`](../security/2026-12-28-baseline-audit.md)

## Context

Prior to PR 1.3, Fincheck emitted security-critical events (sign-ins, refresh rotation, token reuse detection, OAuth linking/unlinking, password changes, data exports, account deletion/reactivation, and financial CRUD mutations) only to ephemeral stdout JSON logs. Forensic investigations and user-facing security activity reviews require a durable, tamper-resistant audit trail in PostgreSQL that contains zero PII or secrets and survives account purges.

## Decisions

### 1. Append-only `audit_logs` table with PostgreSQL trigger enforcement
- Added `AuditLog` (`audit_logs`) and `AuditOutcome` (`audit_outcome`: `SUCCESS` | `FAILURE`) in `api/prisma/schema.prisma`, indexed on `(user_id, created_at)`, `(action, created_at)`, and `(created_at)`.
- `action` is stored as `TEXT` (constrained at compile time by the TypeScript `AuditAction` union) so future domain events do not require `ALTER TYPE` migrations.
- `user_id` is a nullable UUID foreign key referencing `users(id)` with `ON DELETE SET NULL` so audit rows survive account purge while severing the link to deleted user records.
- Database-level immutability is enforced by `trg_audit_logs_append_only` (`BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW`):
  - Rejects all `DELETE` statements (`ERRCODE = '55000'`).
  - Rejects all direct `UPDATE` statements, including manual `UPDATE audit_logs SET user_id = NULL`.
  - Permits `UPDATE` **only** when invoked by PostgreSQL's internal `ON DELETE SET NULL` referential-integrity trigger (`pg_trigger_depth() > 1`) and only when `user_id` transitions from non-null to `NULL` with every other column unchanged.
- Application-level immutability is enforced by `AuditLogService`, which exposes only `record(...)` and `listForUser(...)` (no update or delete methods).

### 2. Strict no-PII / no-secret redaction and keyed IP hashing
- Raw client IPs are never stored. `ip_hash` stores a 64-char hex `HMAC-SHA256(AUDIT_LOG_HMAC_SECRET || JWT_SECRET, 'fincheck-audit-ip:v1:' + ip)` digest (or `NULL` when IP is absent/`unknown`).
- `user_agent` strips control characters, scrubs email/JWT/IPv4 patterns, and truncates to 128 characters.
- `metadata` enforces a strict key allowlist (`ALLOWED_METADATA_KEYS` in `audit-log.sanitizer.ts`) and scrubs string values for email, JWT, and IPv4 patterns. Sensitive keys (`email`, `password`, `token`, `code`, `otp`, `cookie`, `ip`, free-text `name`, etc.) are silently dropped.

### 3. Transactional atomicity vs best-effort recording
- `AuditLogService.record(input, tx?)` accepts an optional `Prisma.TransactionClient`:
  - State-changing mutations (signin, refresh rotation, reuse detection, signout, password change/reset, OAuth link/unlink, deletion confirmation, financial CRUD) write atomically inside the caller's transaction.
  - Failure-path and non-transactional writes run best-effort (`try/catch` logging `audit_log_write_failed`) so an audit write error never breaks authentication or user requests.

### 4. Caller-scoped user activity endpoint (`GET /users/me/audit-logs`)
- Authenticated users can inspect their own paginated security activity (`page`, `pageSize` 1..100, optional `action` filter) ordered newest-first.
- The response omits `ipHash` and `userAgent`, returning `{ id, action, outcome, resourceType, resourceId, metadata, createdAt }`.
- Because it is a `GET` endpoint, `AuthGuard` permits access during the 30-day account-deletion grace period.

## Consequences

- Every critical auth, session, OAuth, account lifecycle, and financial mutation event is durably recorded and protected against accidental or malicious `UPDATE`/`DELETE` at the PostgreSQL layer.
- `AUDIT_LOG_HMAC_SECRET` should be configured as a dedicated secret in production (falling back to `JWT_SECRET` in local dev/test).
- Integration tests and E2E reset endpoints that clear test fixtures use `TRUNCATE TABLE "audit_logs"` rather than `DELETE`.
