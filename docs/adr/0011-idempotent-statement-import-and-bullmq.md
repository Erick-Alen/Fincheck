# ADR-0011: Idempotent OFX/CSV Statement Import and BullMQ Queue Architecture

- **Status:** Accepted
- **Date:** 2026-12-31
- **PR:** 2.2 — Idempotent OFX/CSV Statement Import + BullMQ/Redis

## Context

Users currently record transactions manually or through Fincheck Chat. Importing bank statements (OFX and CSV) requires asynchronous parsing and category suggestion, interactive human review before any ledger mutation, and strict idempotency so retries, multi-tab confirmations, or repeated uploads of the same statement never create duplicate transactions.

## Decisions

### D1: Durable Staging in PostgreSQL (`statement_import_batches`)
Accepted uploads are persisted atomically in `statement_import_batches` as `PENDING` with the SHA-256 hash of the original bytes and temporary `source_bytes` (`BYTEA`) before returning `202 Accepted`. Identical uploads create independent review batches (no unique constraint on `file_hash`), while outstanding `PENDING`/`PROCESSING` batches are capped at 3 per user under an owner row lock. Raw staging bytes are cleared on transition to `READY_FOR_REVIEW`, `FAILED`, `COMMITTED`, or 24-hour expiry (`EXPIRED`), and never leave PostgreSQL into Redis, API projections, user exports, or operational logs.

### D2: Scoped Identity & Lifetime (`statement_import_items`)
Each staged row computes an immutable `source_hash` (SHA-256 of canonical UTF-8 JSON arrays with lowercase UUIDs):
- Prefer `["fitid-v1", userId, bankAccountId, trimmedCaseSensitiveFitId]` when an OFX `FITID` is present.
- Otherwise use `["row-v1", userId, bankAccountId, day, signedAmountCents, normalizedDescription, occurrence]` where `normalizedDescription` is NFKC-normalized, trimmed, whitespace-collapsed, and lowercased, and `occurrence` counts from `1` within identical fallback tuples in source order.

Deduplication is enforced at PostgreSQL via `UNIQUE(user_id, bank_account_id, import_fingerprint)` and `CHECK (import_fingerprint IS NULL OR import_fingerprint = source_hash)`, plus a composite foreign key `(batch_id, user_id, bank_account_id)` to `statement_import_batches(id, user_id, bank_account_id)`. Uncommitted preview rows keep `import_fingerprint = NULL`; commit claims winners atomically under `FOR UPDATE` locks (`users` → `bank_accounts` → `statement_import_batches`). Committed claims survive transaction deletion (`ON DELETE SET NULL` on `transaction_id`) to prevent accidental re-import, and cascade only when the owning account or user is deleted.

**Known identity limitations:**
1. Across partially overlapping non-FITID exports, indistinguishable same-day/same-amount/same-description purchases may align differently by occurrence index.
2. FITID-bearing exports and fallback (non-FITID) exports cannot be reconciled automatically.

### D3: Queue Runtime & Redis Persistence
`docker-compose.yml` provisions `redis:7-alpine` bound to loopback `127.0.0.1:6379` with named volume `fincheck_redisdata:/data`, `--appendonly yes`, `--maxmemory-policy noeviction`, and a `redis-cli ping` healthcheck.

`STATEMENT_IMPORT_QUEUE_MODE` selects `inline` (default in non-production, forbidden in production, zero Redis client construction) or `bullmq` (default in production, requires `REDIS_URL`). BullMQ jobs on queue `statement-import` carry strictly `{ batchId }` with `jobId = batchId` and `removeOnComplete: true, removeOnFail: true`. Workers run with concurrency `2` and close cleanly on shutdown.

### D4: Categorization & Privacy Boundary
Heuristic whole-word keyword matching runs against the owner's same-type categories using `default-categories.ts` aliases. Optional local Ollama fallback (`STATEMENT_IMPORT_LLM=ollama`) is disabled by default independently of chat configuration, restricted to loopback hosts (`127.0.0.1`, `localhost`, `::1`) with redirects disabled, capped at 20 rows per call and 5 calls per batch (5s timeout), and sends only scrubbed merchant words and indexed same-type category labels (no raw files, amounts, dates, UUIDs, or secrets).

### D5: Public Contract & Review Safety
Five authenticated routes under `/imports/statements` enforce global `ThrottlerGuard`, `AuthGuard` (including 30-day deletion grace read-only mode), and `RolesGuard`. Uploads enforce strict multipart limits (1 file, 2 fields <= 128 bytes, 3 parts, 1 byte–5 MiB, UTF-8 without NUL, strict extension/MIME pairing, no XML DTD/entities, OFX nesting <= 32, 1–1,000 rows, BRL, spreadsheet formula/control-character rejection). Review edits require optimistic concurrency (`revision`), and confirmation requires explicit `{ confirm: true, revision }`.

### D6: Transactional Audit Log
Each committed winner emits `TRANSACTION_CREATED` (`resourceType: 'transaction'`) and the batch emits one `STATEMENT_IMPORT_COMMITTED` (`resourceType: 'statement_import_batch'`, `resourceId: batchId`, `outcome: 'SUCCESS'`, `metadata: { transactionsCount: importedCount }`) inside the same Prisma transaction so rollbacks leave zero partial audit records.

## Outage Recovery & Rollback

- **Redis outage:** Accepted uploads remain durably `PENDING` in PostgreSQL with a sanitized warning log. A 30-second recovery scan redispatches `PENDING` batches and reclaims expired 120-second `PROCESSING` leases (up to 3 total attempts). An independent 60-second cleanup pass expires unfinished batches after 24 hours and purges abandoned `READY_FOR_REVIEW`/`FAILED` batches after 30 days even while Redis is down.
- **Rollback:** Stop new upload admission, drain or retain pending batches, shut down workers, and roll back application binaries. Preserve `statement_import_batches` and `statement_import_items` tables so deduplication fingerprints and committed history are never dropped, and never automatically undo confirmed ledger transactions.
