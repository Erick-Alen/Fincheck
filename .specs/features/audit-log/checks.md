# Append-only Audit Log checks

Profile: light
Plan: `.specs/features/audit-log/plan.md`

`$API_TEST` below stands for:
`TEST_DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' npm --prefix api test --`

## Verification Matrix

| Check | Requirement | Proof |
| --- | --- | --- |
| **C1** | Schema migration & zero Prisma drift (AC 1) | `npx --prefix api prisma migrate reset --force --skip-seed && npx --prefix api prisma migrate diff --from-schema-datasource api/prisma/schema.prisma --to-schema-datamodel api/prisma/schema.prisma --exit-code` |
| **C2** | Append-only DB immutability & purge survival (AC 2) | `$API_TEST audit-log.spec.ts -t "enforces append-only immutability at the PostgreSQL layer while surviving user purge"` |
| **C3** | Strict PII & secret redaction + HMAC IP hashing (AC 3) | `$API_TEST audit-log.spec.ts -t "never persists raw PII, secrets, tokens, codes, or raw IPs in audit_logs"` |
| **C4** | Auth, refresh rotation/reuse, OAuth, password, deletion, export & financial mutation coverage (AC 4) | `$API_TEST audit-log.spec.ts -t "records auth, session, OAuth, user lifecycle, and financial mutation events"` |
| **C5** | `GET /users/me/audit-logs` caller scoping, pagination, filtering & 30-day grace-period read access (AC 5) | `$API_TEST audit-log.spec.ts -t "returns caller-scoped paginated audit logs and works during deletion grace period"` |
| **C6** | Full regression suite + builds | Full `api test`, `api build`, `frontend test`, `frontend build` |
