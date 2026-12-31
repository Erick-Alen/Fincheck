# Idempotent OFX/CSV statement import with BullMQ and Redis (PR 2.2)

Profile: ui
Repository profile: **full**. The installed tlc-spec-lean 1.2 validator calls its highest tier `ui`. Include coverage reconstruction, fault injection and screen review.
Base: `7bad84a1911d3ff836598dcb818bd77c1a525228`. Design for review. Write `docs/adr/0011-idempotent-statement-import-and-bullmq.md` during build. The roadmap's 0006 is occupied by refresh rotation.

## Problem

A user with a bank statement currently enters each transaction manually or through chat. They need to review suggested categories, correct mistakes and confirm a batch once. A retry, another tab or a second upload of the same statement must add zero extra transactions. The acceptance evidence is a database count under concurrent commits and an upload-to-review recording.

## Flow

### A. Admission and staging

From Dashboard → Fab → **Import statement**, choose an existing account and one file. Send the browser's IANA time zone. Run the existing global guards before multipart handling. Bound in-memory multipart parsing to one file, two small fields (128 bytes each) and three accepted parts. Check ownership, extension/MIME pairing, size, UTF-8 and content signature before persistence. Lock and recheck the active owner to cap outstanding PENDING/PROCESSING batches at three per user. Save a fresh PENDING batch, SHA-256 of original bytes and temporary PostgreSQL Bytes in one transaction. Return 202 after durable acceptance. Identical uploads have independent reviews. Never use filenames as storage paths.

### B. Dispatch and recovery

The batch row is the durable work record. After commit, dispatch its ID through a queue port. In bullmq mode start a Nest-managed producer and worker, concurrency 2. In both modes on startup and every 30s redispatch pending work and reclaim expired processing leases. Use a bounded scan ordered oldest first. For BullMQ use job ID = batch UUID, remove finished/failed jobs, and close workers, queues, timers and connections on shutdown. A Redis outage leaves accepted work pending with a sanitized warning. Never switch modes on connection failure.

In either mode atomically claim PENDING or expired PROCESSING with a fresh lease token, 120s deadline and incremented attempt. Only the current lease may publish results. Parse and suggest outside DB locks. In a single transaction replace staging bytes with the complete review or a terminal error. Missing/purged, terminal and live-lease redeliveries are no-ops. Transient failures release to PENDING for the next dispatch, at most three claims including crashes. A third failure or expired third lease fails the batch. Use one DB retry budget across both adapters. An independent cleanup pass every minute fails unfinished processing older than 24h and clears bytes even during Redis downtime. When account deletion is pending, stop processing and discard temporary data with a lifecycle error. Recheck owner and lease at publication.

### C. Parse and identify

- Door 5. Accept case-insensitive final `.csv` with `text/csv` or `application/vnd.ms-excel`, `.ofx` with `application/x-ofx`, `application/ofx` or `text/plain`. Require 1–5,242,880 bytes, strict UTF-8 with optional BOM, no NUL. Check CSV header or OFX header/root. Reject binary, archives, XML DTD/entity declarations and external resolution. Limit nested OFX depth to 32. No remote resources.
- Door 5. CSV v1 uses `date,description,amount` with comma/dot decimals or `date;description;amount` with semicolon/comma decimals, standard doubled quotes and quoted separators, LF/CRLF and ISO YYYY-MM-DD. Reject ragged records, invalid quotes and ambiguous separators. OFX supports one BRL bank statement, SGML 1.x or XML 2.x, each STMTTRN using DTPOSTED bank day (first eight digits), TRNAMT, trimmed NAME or fallback MEMO, optional trimmed FITID. Validate calendar days. Reject missing required data, multiple accounts and non-BRL. CSV assumes BRL.
- Parse optional sign and digits with zero to two fractional digits directly into signed integer cents, magnitude 1–2,147,483,647. Negative means OUTCOME, positive INCOME. Zero, overflow, exponents and grouping fail. Preserve the day separately and use the existing `startOfLocalDay(day, calendarFormatter(timeZone))` for the ledger. Require a round-trip to the same day.
- Require 1–1,000 rows. Validate descriptions and PATCH names after Unicode NFKC normalization, reject controls including tab/CR/LF and leading formula markers (=, +, -, @) after whitespace or invisible formatting prefixes. Trim to 1–200 characters without truncation. Signed numeric amounts are parsed separately. Reject the whole invalid statement with a safe reason and optional row number. Never echo a cell.
- Door 2. Hash UTF-8 JSON.stringify arrays with SHA-256, lowercase hex, canonical lowercase UUIDs. Prefer `["fitid-v1",userId,bankAccountId,trimmedCaseSensitiveFitId]`. Otherwise use `["row-v1",userId,bankAccountId,day,signedCents,description,occurrence]` where description is NFKC, trimmed, internal whitespace collapsed to one space and lowercased with JS toLowerCase. Count from 1 within identical fallback tuples in source order before any filtering. Keep source identity immutable through review.
- Flag later identical FITIDs in-file and any prior committed hash as duplicates. The first occurrence wins. Two indistinguishable fallback purchases in a file remain two purchases. Across partial overlapping exports, indistinguishable occurrences may align incorrectly. FITID-bearing and fallback exports cannot be reconciled reliably. Document both limitations in the dialog.

### D. Categorization and review

Match whole normalized keywords against the owner's same-type categories using default-categories aliases (e.g. Mercado → Groceries, Salário → Salary). Only a unique match is a suggestion. Unknown or ambiguous rows remain unassigned unless the optional model resolves them. Skip duplicates. Never create a category, infer an account or invoke chat actions.

Opt-in local Ollama fallback follows expense-model.provider's structured-output pattern with a separate schema. Use only loopback, no redirects, at most 20 unmatched descriptions per call and five calls per batch, 5s each. Send row ordinals, scrubbed merchant words (strip emails, numbers and identifiers) and indexed same-type category labels. Omit raw files, account data, amounts, UUIDs and secrets. Treat text as data. Accept only unique known row/category indices in the submitted group. Timeout, malformed or extraneous output leaves affected rows unassigned. Disable by default independently of chat configuration.

GET history newest first and detail in source order. PATCH rechecks the active owner under lock, then locks the batch and requires the current revision. Permit only READY_FOR_REVIEW nonduplicates. Clear an incompatible category on type change unless a valid replacement is supplied. Allow null while reviewing. Reject a supplied incompatible category with 400. Mark explicit category choices manual and cleared suggestions none. Increment revision on success and return whole-batch counts including unresolved, unskipped rows. Reject stale saves so another tab cannot confirm unseen edits.

### E. Confirmation and ledger

On explicit confirmation lock the owner, account and batch in that order inside a Prisma transaction. Recheck active owner, scope and state. Require a well-formed confirmed request. Return stored COMMITTED summary on replay before testing revision. For READY require the reviewed revision and re-read committed claims under the account lock. Keep disclosed duplicates excluded, flag new conflicts, then exclude user skips. Validate every remaining category against owner and final type in this transaction. A stale or missing category blocks commit.

Claim each winner by setting its item importFingerprint to its source hash. The scoped unique index is the final arbiter. Roll back and re-evaluate on a unique race with one bounded retry. Use set-based writes with generated transaction UUIDs, positive value = abs(cents)/100 and reviewed type/name/category. Preserve TRANSACTION_CREATED audit semantics per inserted transaction and call AuditLogService.record with the transaction client for one batch event. Publish final item dispositions, counts and COMMITTED atomically, including zero winners. A failed write leaves READY and no partial claims. Counts partition totalRows into duplicateCount + skippedCount + importedCount. Account balances and analytics derive from transactions. Refresh client queries only after success.

### F. Dashboard states

Keep the Fab dialog mounted alongside ExpenseChat and return focus to the trigger on close. Put the account selector and upload above recent batches. Open detail with a status heading, then a paged review table and sticky summary with **Confirm & Import**. On narrow screens stack labelled row fields in source order. Include the account, eligible count across all pages and unresolved count before confirmation. Permit explicit zero-winner confirmation. Do not expose mutation controls during grace. Keep history reachable even if creation controls are hidden. Use the authenticated client with FormData and cancel polling on close or sign-out. Never persist file or review data in browser storage.

## Impact

| Front | What changes |
| --- | --- |
| Domain | Staging lives in statement imports. Ordinary transaction DTOs, chat confirmation, manual records and seed identity stay unchanged. |
| Storage | Add batch/item tables and indexes. Existing transactions need no backfill. Temporary file data is private and excluded from API projections, user export, logs and Redis. |
| API | Register in AppModule under global guards, strict DTOs, multipart limits and Swagger bearer contracts. Reuse transaction ownership and audit conventions. |
| Runtime | Add bullmq and parser dependencies with npm lockfile, Redis to Compose, queue and optional model settings to api/.env.example. Today Compose and Gates 1/3 have PostgreSQL only. |
| UI | Dashboard Fab and controlled dialog, authenticated HTTP client and TanStack Query. Existing Overview, Analytics and chat remain usable. |

## Relations

- User owns many BankAccounts. Each StatementImportBatch belongs to one owner and one owned BankAccount. Deleting either cascades to its batches and their StatementImportItems.
- A batch owns ordered items. An item may reference one Category and at most one created Transaction. Deleting either reference sets its link to null. Retain the committed claim even if the transaction moves or is deleted.
- AuditLog retains its existing append-only and user-purge behavior. No cascading batch foreign key into audit history.

## State machine

Creation → PENDING → PROCESSING → READY_FOR_REVIEW → COMMITTED. PROCESSING → PENDING on retry, PROCESSING → PROCESSING on expired lease reclaim. PENDING or PROCESSING → FAILED on expiry or lifecycle cancellation, PROCESSING → FAILED on invalid input or exhaustion. READY edits stay READY. FAILED and COMMITTED are terminal. Retry a failed file as a new upload. Purge abandoned READY and FAILED batches after 30 days from creation. Retain committed history for the lifetime of its account.

## Surface

| Route | In | Out | Status |
| --- | --- | --- | --- |
| `POST /imports/statements` | multipart file, bankAccountId, timeZone | {id,status:PENDING} | 202, 400, 401, 403, 404, 413, 415, 429 |
| `GET /imports/statements` | page, pageSize | {items:Summary[],page,pageSize,total} | 200, 400, 401, 429 |
| `GET /imports/statements/:id` | UUID, page, pageSize | Summary + {items:Item[],page,pageSize,total} | 200, 400, 401, 404, 429 |
| `PATCH /imports/statements/:id/items/:itemId` | UUIDs, revision and ≥1 of name, type, categoryId or skip | {item,summary} | 200, 400, 401, 403, 404, 409, 429 |
| `POST /imports/statements/:id/commit` | UUID, {confirm:true,revision} | Summary | 200, 400, 401, 403, 404, 409, 429 |

Summary = id, bankAccountId, timeZone, createdAt, status, revision, totalRows, duplicateCount, skippedCount, unresolvedCount, importedCount, errorMessage. Item = id, rowNumber, day, signedAmountCents, name, type, categoryId, suggestionSource (keyword/model/manual/none), duplicate, skip, transactionId. Pages start at 1, size defaults to 50, maximum 100. Break history ties by ID descending. No public hash, lease or byte fields.

Use existing unversioned Nest errors (statusCode and message for validation, existing guard envelopes). Invalid DTO or confirmation → 400, missing/foreign resource → 404, empty file → 400, oversized file → 413, unsupported pairing/content → 415, stale revision/state/duplicate edit/unresolved rows → 409 with code STALE_REVIEW, INVALID_STATE, DUPLICATE_ITEM or CATEGORY_REQUIRED. Preserve global throttle (default 300/60s), return 429 on throttle or outstanding cap. Parse errors after acceptance appear only in FAILED detail/history as INVALID_STATEMENT, ROW_LIMIT, UNSAFE_TEXT, PROCESSING_FAILED, EXPIRED or ACCOUNT_INACTIVE.

## Landing

| One-way door | Literal shape | Alternative rejected |
| --- | --- | --- |
| D1 Durable staging | StatementImportBatch → statement_import_batches, UUID id/userId/bankAccountId, fileHash, format, timeZone, sourceBytes?, status enum PENDING/PROCESSING/READY_FOR_REVIEW/COMMITTED/FAILED, revision and counts default 0, errorMessage?, attempts, leaseToken?, leaseUntil?, createdAt/updatedAt. Index (status,createdAt) and (userId,createdAt,id). | Process memory loses accepted uploads on restart. Unique fileHash suppresses independent reviews. |
| D2 Identity and lifetime | StatementImportItem → statement_import_items, UUID id/batchId/userId/bankAccountId, rowNumber, day, signedAmountCents Int, sourceHash, importFingerprint?, name, type, categoryId?, suggestionSource, skip, duplicate, transactionId? unique. UNIQUE(batchId,rowNumber), UNIQUE(userId,bankAccountId,importFingerprint), composite FK to batch scope. CHECK fingerprint IS NULL OR fingerprint = sourceHash. Use v1 arrays in Flow C above. | Unique staging hashes would lose duplicate previews. Transaction-only identity would be lost on deletion or account moves. |
| D3 Runtime | redis:7-alpine, loopback port 6379, named fincheck_redisdata:/data, AOF, noeviction, redis-cli ping healthcheck. BullMQ statement-import payload {batchId}. STATEMENT_IMPORT_QUEUE_MODE=inline or bullmq, REDIS_URL required for bullmq. | Eager Redis connections break test boot. Raw file jobs replicate private data. |
| D4 Suggestion boundary | STATEMENT_IMPORT_LLM=off or ollama, explicit loopback URL and model via STATEMENT_IMPORT_OLLAMA_URL and STATEMENT_IMPORT_OLLAMA_MODEL. Only category suggestions. | Inheriting cloud chat settings silently exports statement content. |
| D5 Public contract | Five routes above, review revision starts at 0, explicit confirm:true, BRL and v1 parsing rules. | Auto-commit or last-write-wins can post unseen edits. |
| D6 Audit | STATEMENT_IMPORT_COMMITTED, resourceType statement_import_batch, resourceId batch UUID, outcome SUCCESS, metadata {transactionsCount: importedCount}. | Best-effort audit outside the transaction can lose evidence or double count retries. |

## Migration & rollout

Deploy additive migration and generate Prisma first. Configure production bullmq with a private Redis URL before starting workers. Reject invalid modes, missing bullmq URL or production inline at startup. Default nonproduction to inline (deferred in-process dispatch through the same processor), production to bullmq. Pin inline and LLM off in Gates 1 and 3 including the Playwright API process. No Redis client construction in inline mode. Exercise live Redis separately against Compose. On rollback stop admission, drain or retain work, stop workers and roll back binaries. Preserve tables and claims for recovery. Never drop dedup history or undo confirmed ledger writes automatically.

## Out of scope

Bank connections, cross-format fuzzy matching, reconciliation with manual entries, transfers, currency conversion, cloud model submission, statement downloads and automatic posting need separate product or privacy decisions.

## Assumptions

| Assumption | Chosen default | Rationale | Confirmed? |
| --- | --- | --- | --- |
| Supported banks | BRL, UTF-8, two CSV dialects and single-account OFX above | Deterministic parsing without guessing locale | n |
| Deleted imports | Keep claims and committed review history until account deletion | Prevent accidental replay after ledger edits, at a privacy cost | n |
| Sensitive staging | Temporary DB bytes up to 24h plus cleanup interval, abandoned review retention 30 days | Crash recovery without another storage service. Backup retention follows DB policy | n |
| AI | Optional local Ollama only | No implicit third-party sharing | n |

Open questions: none without a proposed default. Review the four assumptions before build.

## Observable

| Surface | Decision | Landing |
| --- | --- | --- |
| Upload and history | Empty account guidance, limits, loading, retry, newest first | AC 3, 15 |
| Review | Ordered rows, duplicate/skip distinction, explicit confirmation, stale and read-only views | AC 10–12, 16 |
| API | Auth, errors, rate limits, pagination, replay | AC 3–5, 9–13 |
| Worker | Safe failure reason, retry deadline and cleanup | AC 6–8, 14 |

## Sources

- [Engineering guide](../../../AGENTS.md), [roadmap PR 2.2](../../../docs/roadmap.md), [ADR index](../../../docs/adr/README.md).
- [Prisma schema](../../../api/prisma/schema.prisma), [transactions](../../../api/src/modules/transactions/transactions.service.ts), [category aliases](../../../api/src/modules/categories/default-categories.ts), [audit service](../../../api/src/modules/audit-log/audit-log.service.ts), [chat provider](../../../api/src/modules/transaction-chat/expense-model.provider.ts).
- [Dashboard](../../../frontend/src/view/pages/Dashboard/index.tsx), [Compose](../../../docker-compose.yml), [PR gates](../../../.github/workflows/pr-gates.yml).

## Criteria

### S1: Stable identity and storage (P1)

**Acceptance Criteria**

1. WHEN two items claim the same owner/account/hash THEN PostgreSQL SHALL accept at most one non-null claim while allowing unclaimed previews and other scopes.
2. WHEN a source row is parsed THEN its v1 identity SHALL survive unrelated row ordering and review changes while preserving distinct fallback occurrences.

### S2: Protected admission and parsing (P1)

**Acceptance Criteria**

3. WHEN a valid owned statement is submitted THEN the API SHALL persist a fresh PENDING batch before 202 and enforce the admission bounds in A and C.
4. IF access is invalid THEN the API SHALL enforce 401 for revoked sessions before deletion checks, 403 ACCOUNT_PENDING_DELETION for grace mutations, 404 for foreign resources and 429 for exceeded limits.
5. IF any record violates C THEN the processor SHALL fail the entire accepted batch with zero staged items and zero ledger changes.

### S3: Recoverable asynchronous suggestions (P1)

**Acceptance Criteria**

6. WHEN a batch is dispatched THEN both modes SHALL run the same processor with zero Redis connections in inline and only the batch ID in BullMQ.
7. IF delivery fails, repeats or stalls THEN the processor SHALL follow B's lease, retry and expiry rules without overwriting published reviews.
8. WHEN category matching runs THEN the worker SHALL suggest only owned compatible categories under D, leave unresolved matches null and make zero ledger writes.

### S4: Review and atomic confirmation (P1)

**Acceptance Criteria**

9. WHEN an owner reads history or detail THEN the API SHALL expose only the paginated Surface projection, including during deletion grace.
10. WHEN an owner edits a row THEN the API SHALL enforce the field, state, revision and category rules in D.
11. IF a first confirmation is absent, stale or incomplete THEN the API SHALL reject commit without ledger or audit writes.
12. WHEN valid batches commit repeatedly or concurrently THEN the ledger SHALL contain one transaction per distinct eligible scoped identity and return stable final counts per batch.
13. WHEN a commit succeeds THEN the API SHALL persist D6 and one creation audit per winner atomically with the claims and ledger rows.
14. WHEN cleanup, deletion or a processing error occurs THEN the system SHALL enforce the specified retention periods, cascade rules and zero raw statement data in operational logs, audit or jobs.

### S5: Dashboard import journey (P1)

**Acceptance Criteria**

15. WHEN the dialog opens THEN it SHALL offer account selection, accepted formats, limits, no-account guidance and resumable history, poll an open pending or processing detail every 2s and stop on close or exit from processing states.
16. WHILE reviewing, the dialog SHALL show source day, name, signed amount, category, type, skip and duplicate state in row order, disable duplicate edits and block Confirm & Import during saves, unresolved eligible rows or read-only grace.
17. WHEN confirmation succeeds THEN the dialog SHALL show imported, duplicate and skipped counts and invalidate BANK_ACCOUNTS, TRANSACTIONS, ANALYTICS and import queries. On stale review reload before reconfirmation. Show retry for transport errors and re-upload for FAILED.

### S6: Operational evidence (P2)

**Acceptance Criteria**

18. WHEN the change ships THEN Gates 1–3 SHALL pass without Redis, a live BullMQ smoke run SHALL reach review, and ADR-0011, zero-duplicate evidence and a synthetic upload-to-review video SHALL accompany the PR.

## Build sequence

Land S1 before S2 and S3. Exercise the complete ingestion path before S4, then wire S5 against the confirmed contracts. Finish with S6 including ADR index and roadmap reference correction. No production work in this specification commit.

## Verification hand-off

A fresh verifier after implementation compares the base above to feature HEAD against every check, recomputes coverage, injects faults per assertion surface, inspects each screen and records located evidence and gaps in verification.md.
