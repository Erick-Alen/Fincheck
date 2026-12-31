# Idempotent OFX/CSV statement import with BullMQ and Redis checks

Profile: ui
Repository profile: **full** (highest installed validator tier). [Plan](plan.md) · 6 slices · 18 criteria · 6 doors. Proposed proofs for build, no implementation results claimed.

## Intent

Prove zero extra ledger rows at the PostgreSQL boundary, even when two distinct batches both looked new at review. Test the same processor in both modes. Use synthetic files and isolated owners. No real financial statements, model credentials or production databases.

From repository root with npm dependencies, Chromium, GStreamer and disposable PostgreSQL available, use this setup for the commands below. Only reset the dedicated test schema. Each named selector must exist and execute at feature HEAD. API Vitest files belong under api/src. Use a separate smoke script outside the Vitest include glob for live Redis.

```sh
export TEST_DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test'
export DATABASE_URL="$TEST_DATABASE_URL" JWT_SECRET=fincheck-test-secret
export STATEMENT_IMPORT_QUEUE_MODE=inline STATEMENT_IMPORT_LLM=off
unset REDIS_URL
(cd api && npx prisma generate && npx prisma migrate reset --force --skip-seed &&
 npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --exit-code)
```

## Checks

### S1 - Stable identity and storage

**C1** - PostgreSQL accepts two null claims, rejects a second non-null claim in the same scope, accepts another account, rejects inconsistent batch scope, mismatched hashes, repeated row numbers and repeated non-null transaction links. Run after zero-drift setup. (AC 1)
Proof: `npm --prefix api test -- statement-storage.spec.ts -t "enforces scoped claims"`

**C2** - For user 00000000-0000-4000-8000-000000000001 and account 00000000-0000-4000-8000-000000000002, FITID " Ab9 " hashes to e44568c400daca1d0cf1d9d9484b84600357dbcc1afa6b550bdbcf2165ddd451. First fallback 2026-12-01, -1234, " CAFÉ  Central " hashes to a36396d23116ac3f92ba67e23e6b13a71ea849fa645a23d261d8af5fc632fac4. Vary composition, whitespace and unrelated order for equality. Vary case of FITID, sign, date, occurrence, user and account for inequality. (AC 2)
Proof: `npm --prefix api test -- statement-identity.spec.ts -t "matches v1 vectors"`

### S2 - Protected admission and parsing

**C3** - With dispatch paused, POST /imports/statements twice with identical bytes yields two 202 IDs, each PENDING with equal raw SHA-256, original bytes and zero counts. Cover all four MIME pairs, mixed-case extensions and exactly 5 MiB. (AC 3)
Proof: `npm --prefix api test -- statement-http.spec.ts -t "stages before dispatch"`

**C4** - Admission creates zero batches on missing/extra fields or files, invalid UUID/zone, empty file (400), 5 MiB + 1 (413), wrong MIME, extension, header, binary, NUL, malformed UTF-8, DTD or entity declarations (415). (AC 3)
Proof: `npm --prefix api test -- statement-http.spec.ts -t "rejects invalid envelopes"`

**C5** - Table-driven over all five routes, absent, expired, tokenVersion-revoked, password-revoked and past-purge tokens give 401. Current grace token returns 200 on both reads, 403 ACCOUNT_PENDING_DELETION on all three mutations with zero writes. Revocation wins during grace. (AC 4, 9)
Proof: `npm --prefix api test -- statement-http.spec.ts -t "preserves session ordering"`

**C6** - Foreign account, batch, item, cross-batch item or category gives 404 on applicable routes, no writes and no owner data, including for another administrator. List excludes foreign batches. (AC 4)
Proof: `npm --prefix api test -- statement-http.spec.ts -t "isolates owners"`

**C7** - Four parallel uploads with worker held yield three 202 and one 429. A second owner can still upload. With throttle set to one per minute each route's second request gives 429. (AC 4)
Proof: `npm --prefix api test -- statement-http.spec.ts -t "bounds admission and requests"`

**C8** - Both CSV dialects, BOM, escaped quotes, CRLF/LF, SGML and XML produce the same bank day and signed cents for equivalent records. Cover NAME/MEMO, absent FITID, 1 and 1,000 rows, ±1 and ±2,147,483,647 cents, 32 levels and 1/200-character names. (AC 2, 5)
Proof: `npm --prefix api test -- statement-parser.spec.ts -t "parses supported statements"`

**C9** - After a valid header, zero rows, 1,001 rows, malformed quotes, wrong width, XML depth 33, two accounts, non-BRL, impossible day, empty or 201-character description, grouping, exponent, zero, third decimal and overflow each produce FAILED with INVALID_STATEMENT or ROW_LIMIT, zero items and zero transactions even with a valid first row. (AC 5)
Proof: `npm --prefix api test -- statement-processing.spec.ts -t "rejects whole malformed statements"`

**C10** - Quoted or unquoted formula prefixes =, +, -, @ including fullwidth forms, space/invisible prefixes, tabs and CR/LF in text give UNSAFE_TEXT after upload or 400 on PATCH. Negative numeric amounts still parse. (AC 5, 10)
Proof: `npm --prefix api test -- statement-safety.spec.ts -t "blocks spreadsheet formulas"`

### S3 - Recoverable asynchronous suggestions

**C11** - Inline boot and deferred processing reach READY_FOR_REVIEW with zero Redis constructors or model calls. Invalid mode, production inline and bullmq without REDIS_URL fail configuration. Test production default and nonproduction default. (AC 6)
Proof: `npm --prefix api test -- statement-queue.spec.ts -t "selects explicit runtime"`

**C12** - Inject fake BullMQ constructors. Assert queue statement-import, job ID equal to UUID, payload exactly {batchId}, completion/failure removal, sanitized enqueue failure leaving PENDING and shutdown closing connections. (AC 6, 7)
Proof: `npm --prefix api test -- statement-queue.spec.ts -t "publishes only batch ids"`

**C13** - A fake BullMQ Worker receives concurrency 2, delegates the supplied ID to the shared processor and closes on destroy. Missing, live and terminal deliveries cause zero publications or edits. (AC 6, 7)
Proof: `npm --prefix api test -- statement-worker.spec.ts -t "handles redelivery and shutdown"`

**C14** - A lost enqueue is recovered on startup or the 30s scan. Race two consumers against PostgreSQL, expire a lease at 120s, publish with its successor, then finish the stale worker. Exactly one review survives including subsequent edits. (AC 7)
Proof: `npm --prefix api test -- statement-processing.spec.ts -t "fences stale workers"`

**C15** - Transient failures return to PENDING twice, then FAILED PROCESSING_FAILED on third failure or third lease expiry. Terminal delivery never makes a fourth claim. (AC 7)
Proof: `npm --prefix api test -- statement-processing.spec.ts -t "exhausts three claims"`

**C16** - Mercado and Salário select only owned Groceries/OUTCOME and Salary/INCOME including legacy aliases. Ambiguous, absent and incompatible matches remain null. Duplicates get no suggestion. No new categories or transactions. (AC 8)
Proof: `npm --prefix api test -- statement-categories.spec.ts -t "grounds keyword suggestions"`

**C17** - Stub loopback Ollama for 101 unmatched rows. At most five requests of 20 rows, no redirects, no raw identifiers, amounts or account data. Only in-group valid category indices apply. Malformed, injected, duplicate, foreign, incompatible, missing, 5s timeout and network failures leave affected rows null and review available. Reject non-loopback config. (AC 8)
Proof: `npm --prefix api test -- statement-categories.spec.ts -t "bounds local suggestions"`

### S4 - Review and atomic confirmation

**C18** - GET /imports/statements and GET /imports/statements/:id return exact Summary and Item fields, descending creation/ID and ascending row order respectively. Test default 50, 1, 100, empty page, 400 on page 0, size 101 or malformed ID, and 404 for missing detail. (AC 9)
Proof: `npm --prefix api test -- statement-http.spec.ts -t "paginates private projections"`

**C19** - PATCH /imports/statements/:id/items/:itemId edits name, compatible category, type and skip, clears incompatible categories and increments revision once per save. Reject empty edits, wrong type/category combination, invalid values or immutable fields with 400, duplicate with 409 DUPLICATE_ITEM and non-ready with 409 INVALID_STATE. Source hash never changes. (AC 2, 10)
Proof: `npm --prefix api test -- statement-review.spec.ts -t "limits review edits"`

**C20** - Concurrent PATCH at revision 0 yields one 200 and one 409 STALE_REVIEW. Race PATCH against commit at the same revision. Either the edit wins and confirmation is stale or commit wins and PATCH sees INVALID_STATE. No unseen edits post. (AC 10, 11)
Proof: `npm --prefix api test -- statement-review.spec.ts -t "serializes revisions"`

**C21** - POST /imports/statements/:id/commit without literal true and valid revision gives 400. Pending, processing, failed, stale or unassigned eligible rows including deleted categories give 409 INVALID_STATE, STALE_REVIEW or CATEGORY_REQUIRED as applicable. Zero ledger, claim or success audit delta. (AC 11)
Proof: `npm --prefix api test -- statement-commit.spec.ts -t "requires current complete confirmation"`

**C22** - Commit FITIDs A,A,B,C with B skipped, C recategorized and renamed. Expect total 4, imported 2, duplicate 1, skipped 1, two links. Verify positive ledger values, reviewed types, local December 1 in America/Sao_Paulo, account balance and monthly analytics through existing APIs. (AC 12)
Proof: `npm --prefix api test -- statement-commit.spec.ts -t "posts reviewed values"`

**C23** - Table-driven OFX with FITIDs, FITID-less OFX and CSV. Each fresh account imports two purchases with identical fallback tuples where applicable. Re-upload identical bytes and commit again. Assert importedCount 0, duplicateCount 2, ledger 2, balance unchanged. For a separate three-row fixture insert an unrelated row, commit it once, reorder it and repeat. Another owned account imports both. (AC 2, 12)
Proof: `npm --prefix api test -- statement-commit.spec.ts -t "adds zero on reimport"`

**C24** - Barrier two independent HTTP commits on one ready batch with two eligible rows. Both return 200 with identical final counts, including retry after lost response. Database shows two transactions, two claims and one batch event. (AC 12, 13)
Proof: `npm --prefix api test -- statement-races.spec.ts -t "replays one batch"`

**C25** - Concurrent uploads of the same two-row file reach two READY reviews with zero prior duplicates. Commit through separate DB sessions together for both FITID and fallback fixtures. Sorted imported counts [0,2], duplicate counts [0,2], two COMMITTED summaries, two claims, two transactions, two creation events and two batch events. Assert actual grouped SQL counts, no duplicate group. (AC 12, 13)
Proof: `npm --prefix api test -- statement-races.spec.ts -t "arbitrates independent batches"`

**C26** - Force the second insert or transactional audit write to fail. READY, zero claims, zero new ledger rows and zero new audits survive. Retry succeeds once with exact D6 metadata and TRANSACTION_CREATED per winner. (AC 13)
Proof: `npm --prefix api test -- statement-commit.spec.ts -t "rolls back partial publication"`

**C27** - Success, failure, pending deletion during processing and 24h timeout during Redis outage clear bytes by the next cleanup minute. Check ACCOUNT_INACTIVE and EXPIRED, retention just before/after 30 days, and zero sentinel filename, cell, FITID, hash, token, IP or file bytes in logs, audit and job data. (AC 7, 14)
Proof: `npm --prefix api test -- statement-lifecycle.spec.ts -t "expires private staging"`

**C28** - Deleting a posted transaction clears its link, leaves its claim and prevents reimport. Removing the account or purging its owner removes batches and items. Late jobs do nothing. Audit survives with null user after purge. (AC 1, 14)
Proof: `npm --prefix api test -- statement-lifecycle.spec.ts -t "retains claims until cascade"`

### S5 - Dashboard import journey

**C29** - Fab opens Import statement with focus inside. Cover loading, no accounts, file guidance, limitations and multipart account/file/zone submission. Reopen history and resume an existing batch. Fake clock verifies 2s polling only for visible PENDING/PROCESSING, none after close, READY, FAILED or COMMITTED. Show re-upload on failure and retry on network error. (AC 15, 17)
Proof: `npm --prefix frontend test -- StatementImport.test.tsx -t "resumes and polls"`

**C30** - Table shows all review fields in source order and separates new, skipped and locked duplicate rows. Save name/type/category/skip inline. Disable confirmation while saving, when unresolved on another page or during grace. A 409 reloads the new revision and requires a new click. No automatic POST. Grace permits history only. (AC 16, 17)
Proof: `npm --prefix frontend test -- StatementImport.test.tsx -t "guards confirmation"`

**C31** - Double click Confirm & Import sends one confirmed revision. Only success displays final counts and invalidates BANK_ACCOUNTS, TRANSACTIONS, ANALYTICS and import list/detail prefixes. Failure retains review for retry. (AC 17)
Proof: `npm --prefix frontend test -- StatementImport.test.tsx -t "refreshes after success"`

### S6 - Operational evidence

**C32** - Chromium via the actual Nest E2E process, inline queue, no model or Redis. From Fab upload synthetic CSV, review, edit, skip, confirm, inspect Overview and Analytics and reimport with zero additional rows. Repeat OFX review at mobile width. Check keyboard focus return and accessible row controls. Record the same journey separately for the PR. (AC 15–18)
Proof: `npm --prefix frontend run test:e2e -- statement-import.spec.ts --grep "review and reimport" && npm --prefix frontend run test:e2e:record -- statement-import.spec.ts --grep "review and reimport" && find frontend/test-results -name '*.webm' -size +0c -print -quit | grep -q .`

**C33** - With an isolated Compose project and disposable DB, real Redis becomes healthy, persists across restart and reports noeviction. The build-provided smoke script selects the named scenario via --grep, starts the actual bullmq adapter, submits a synthetic upload with worker held, restarts Redis, starts consumption, observes READY once within 60s, zero transactions, then closes handles. Reject timeout or missing Redis. Never run against a shared broker. (AC 6, 18)
Proof: `docker compose up -d --wait redis && STATEMENT_IMPORT_QUEUE_MODE=bullmq REDIS_URL=redis://127.0.0.1:6379 npm --prefix api run smoke:statement-import -- --grep "redis restart to review"`

**C34** - A repository contract test reads Compose, example env, workflow, Playwright server wiring, ADR-0011, ADR index and roadmap. Assert D3 settings, inline and model-off in Gates 1 and 3, inherited API environment, existing migration/build/test steps and correct ADR link. ADR covers D1–D6, identity limitations, privacy, outage recovery and rollback. Also run all regression gates below. (AC 18)
Proof: `npm --prefix api test -- statement-runtime.spec.ts -t "documents and isolates queue modes"`

## Live & regression gates

Apply the setup and run these unfiltered without Redis before C33. Require green exit codes and record actual Gate 1/2/3 runs when a PR exists. Keep Gate 3's retain-on-failure policy separate from local recording. Attach C23/C25 before/after counts and C32 video using synthetic data only.

```sh
npm --prefix api test && npm --prefix api run build &&
npm --prefix frontend test && npm --prefix frontend run build &&
CI=true PLAYWRIGHT_SLOW_MO=0 PLAYWRIGHT_VIDEO=retain-on-failure npm --prefix frontend run test:e2e
```

## Door proofs

| Door | Proven by |
| --- | --- |
| D1 staging | C1, C3, C14, C27 |
| D2 scoped identity | C1, C2, C19, C23–C25, C28 |
| D3 queue and persistence | C11–C15, C33, C34 |
| D4 local suggestions | C16, C17 |
| D5 review contract | C3–C10, C18–C25, C29–C32 |
| D6 audit | C24–C28 |

## Coverage

| Set (size) | Member -> proof | Unproven |
| --- | --- | --- |
| POST /imports/statements (8) | 202 C3 · 400 C4 · 401 C5 · 403 C5 · 404 C6 · 413 C4 · 415 C4 · 429 C7 | - |
| GET /imports/statements (4) | 200 C18 · 400 C18 · 401 C5 · 429 C7 | - |
| GET /imports/statements/:id (5) | 200 C18 · 400 C18 · 401 C5 · 404 C6 · 429 C7 | - |
| PATCH /imports/statements/:id/items/:itemId (7) | 200 C19 · 400 C19 · 401 C5 · 403 C5 · 404 C6 · 409 C20 · 429 C7 | - |
| POST /imports/statements/:id/commit (7) | 200 C22 · 400 C21 · 401 C5 · 403 C5 · 404 C6 · 409 C21 · 429 C7 | - |
| Lifecycle (9) | creation C3 · claim C14 · reclaim C14 · retry C15 · pending failure C27 · processing failure C9 · ready C14 · edit C19 · commit C22 | - |
| Failure reasons (6) | INVALID_STATEMENT C9 · ROW_LIMIT C9 · UNSAFE_TEXT C10 · PROCESSING_FAILED C15 · EXPIRED C27 · ACCOUNT_INACTIVE C27 | - |
| Formats (4) | comma C8 · semicolon C8 · SGML C8 · XML C8 | - |
| Identity (3) | FITID C2 · CSV C23 · fallback OFX C23 | - |
| Queue modes (2) | inline C11 · bullmq C12, C13, C33 | - |
| Suggestions (4) | keyword C16 · model C17 · manual C19 · none C16 | - |
| Dashboard (5) | upload/history C29 · pending C29 · review C30 · failed C29 · committed C31 | - |
| Gates (3) | API C34 · frontend C34 · Playwright C32, C34 | - |

## Test policy

| Code | Required proofs | Coverage expectation |
| --- | --- | --- |
| Parser, hash, categorizer | Unit vectors plus worker/HTTP integration | Every dialect, bound, identity branch, untrusted model outcome |
| Claim, revision, ownership and lifecycle decisions | Real PostgreSQL plus authenticated HTTP | Separate sessions, synchronized races, forced rollback, replays and purge |
| Queue boundary | Fake producer and worker, inline Nest startup, live smoke | Both modes, no eager sockets, outage, shutdown and redelivery |
| Dashboard | Component tests plus real Playwright | Inspect copy and arrangement on upload/history, progress, review, failure and receipt at desktop/mobile widths |
| Wiring and audit | Consumer assertions plus full gates | No skipped selector, leaked data or disconnected production path |

## Swept

- validation: C2–C4, C8–C10, C18–C21
- failure modes: C9, C15, C21, C26, C29–C31
- idempotency: C1, C2, C13, C23–C25, C28
- authorization: C5–C7, C16, C19, C30
- concurrency: C7, C14, C20, C24, C25
- data lifecycle: C1, C27, C28
- dependency failure: C11–C15, C17, C26, C33
- state transitions: C3, C9, C13–C15, C19–C22, C27
- observability: C12, C24–C27, C32–C34

## Handoff

One builder. At base, wc -c totals 34,426 bytes for the API service, audit, provider and bootstrap sample plus 41,006 for schema, configuration, Dashboard entry points and docs. Allow 240,000 additional bytes for migration, new sources, fixtures, tests and docs across S1–S6 (30k + 40k + 45k + 55k + 45k + 25k). Exclude generated lockfile churn from reading. (75,432 + 240,000) / 4 ≈ 78,858 tokens under the 150k default budget. Estimate only.

After the final implementation commit a fresh verifier runs every selector, recomputes the coverage join from the plan, reviews each policy row and screen, and injects at least one fault per assertion surface (including dropped uniqueness, ignored revisions, duplicate delivery, missing audit rollback and omitted cache refresh). Record file:line evidence, killed faults, live results and gaps in verification.md under the same ui profile. Run validate_verification.py before claiming feature completion.
