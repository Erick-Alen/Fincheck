# Proactive AI Copilot, SSE and offline AI evals checks

Profile: ui
Repository profile: **full** (highest installed tier). [Plan](plan.md) · 6 slices · 22 criteria · 6 doors. Proposed selectors for implementation, not observed results.

## Intent

Prove the caller sees only their structured history and traceable numbers, partial streams cannot authorize actions, and CI detects unsafe proposals without provider access. Use synthetic owners A and B with distinct labels and balances. Run from repository root with Node 20, installed dependencies, GStreamer, Chromium and a disposable PostgreSQL instance. Reset only this isolated schema. Reuse the serial API Vitest setup, Nest configureApp and existing Playwright extractor override. No real keys or user data.

```sh
export TEST_DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test'
export DATABASE_URL="$TEST_DATABASE_URL" JWT_SECRET=fincheck-test-secret
export STATEMENT_IMPORT_QUEUE_MODE=inline STATEMENT_IMPORT_LLM=off
unset EXPENSE_CHAT_LLM_PROVIDER EXPENSE_CHAT_GEMINI_API_KEY REDIS_URL
(cd api && npx prisma generate && npx prisma migrate reset --force --skip-seed &&
 npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --exit-code)
```

## Checks

### S1 - Private, resumable history

**C1** - D1/D2 migration passes drift check. Direct SQL rejects duplicate sequence, wrong owner for message or linked proposal and missing parents. A legacy proposal with null link remains valid. (AC 1)
Proof: `npm --prefix api test -- copilot-history.spec.ts -t "enforces scoped history keys"`

**C2** - POST {} → 201 revision 0. After 21 sessions and 21 pairs in one, GET list and detail → 200 with total 21, default 20 then 1, deterministic ID ties, latest page sequences 3–42 ascending and ANSWERED status for non-preview results. Resume via messages → revision 22 and two more rows. (AC 1)
Proof: `npm --prefix api test -- copilot-history.spec.ts -t "pages complete turns"`

**C3** - 400 for extra create key, page 0, size 51 on both reads, malformed detail/delete/confirm UUID, invalid insights zone, missing stream envelope, partial messages envelope, negative revision, wrong role or 1001-character message. Size 50 and a 1000-character valid input pass. (AC 1)
Proof: `npm --prefix api test -- copilot-history.spec.ts -t "rejects invalid contracts"`

**C4** - A sees no B sessions or totals. Using B or unknown UUID in detail, clear, JSON, stream or confirm yields identical 404 per route, zero provider calls and unchanged B rows. (AC 1)
Proof: `npm --prefix api test -- copilot-history.spec.ts -t "conceals foreign resources"`

**C5** - Parameterize all eight routes. Absent or revoked bearer (also during grace) and elapsed grace return 401. Valid grace yields 200 for all three GETs, 403 ACCOUNT_PENDING_DELETION for all five writes and transcription, no SSE headers, provider calls or writes. (AC 2)
Proof: `npm --prefix api test -- copilot-history.spec.ts -t "guards every route"`

**C6** - Barrier two HTTP prepares on revision 0 across transports. Exactly one success, one STALE_SESSION (409 before headers or terminal error), revision 1, two messages and one PENDING preview. Both transports reject a known stale revision with HTTP 409. (AC 3)
Proof: `npm --prefix api test -- copilot-history.spec.ts -t "serializes revision"`

**C7** - Force second message or proposal insert failure. Verify original revision, original active previews and zero new messages or proposals. Schedule deletion while extractor waits and verify zero publication. (AC 3)
Proof: `npm --prefix api test -- copilot-history.spec.ts -t "rolls back publication"`

**C8** - DELETE → 204 then 404. Race against a blocked append and separately against confirm. No surviving session, linked receipt or preview, at most one previously authorized ledger change. Existing ledger rows, audit and other sessions unchanged. (AC 4)
Proof: `npm --prefix api test -- copilot-history.spec.ts -t "clears without resurrection"`

**C9** - Purge A with active proposals and confirmed history. Zero A sessions, messages and proposals, preserved audit rows with null userId and untouched B. (AC 4)
Proof: `npm --prefix api test -- copilot-history.spec.ts -t "purges history"`

**C10** - Seed canaries in input, draft labels, provider error and audio transcript. Assert exact D1 field allowlist on rows and history JSON, zero canaries, email, JWT, password, OTP, IP, audio or provider body in those projections, captured logs and audit metadata. (AC 5)
Proof: `npm --prefix api test -- copilot-history.spec.ts -t "projects only summary fields"`

### S2 - Grounded previews and confirmation

**C11** - Remove purpose, amount, date, account or required category in turn while extractor supplies it. Both session transports ask for the missing field even with one owned account. No invented value survives in draft, summary or proposal. Explicit R$ 45,90 and ontem at 2027-01-01T01:00Z in America/Sao_Paulo resolve to 4590 and 2026-12-30. (AC 6)
Proof: `npm --prefix api test -- copilot-review.spec.ts -t "requires transaction evidence"`

**C12** - Missing name, opening balance or color yields the corresponding question. Explicit zero is preserved. Missing type alone yields three unselected CHECKING, INVESTMENT and CASH options, no chosen type in history and no account write. (AC 6)
Proof: `npm --prefix api test -- copilot-review.spec.ts -t "asks before choosing account facts"`

**C13** - Verify five distinct clauses keep amounts and dates separate, six produce no proposals, a lone target amount never becomes the update amount and a foreign selection never enters a preview. (AC 6, 7)
Proof: `npm --prefix api test -- copilot-review.spec.ts -t "isolates clauses and targets"`

**C14** - Plant forged instructions in a label, prior summary fixture and model output. Inspect extractor inputs for zero history, analytics or other-owner data. Extra tool/confirm keys on HTTP → 400. Invalid extractor shape produces no live capability or ledger change. (AC 7)
Proof: `npm --prefix api test -- copilot-review.spec.ts -t "contains untrusted instructions"`

**C15** - Before confirm, ledger and accounts unchanged. Race two confirms for one option. Both 200 receipts match, exactly one reviewed write, one CONFIRMED summary, no pending siblings. Race distinct siblings separately and observe only one success. Replay at 23h succeeds, after 24h returns 409 or cleanup 404 with confirmed summary intact. (AC 8)
Proof: `npm --prefix api test -- copilot-review.spec.ts -t "confirms a chosen preview once"`

**C16** - Force status update failure in confirm. Financial rows, transactional audit rows and receipt stay unchanged, original preview remains pending. (AC 8)
Proof: `npm --prefix api test -- copilot-review.spec.ts -t "rolls back receipt failure"`

**C17** - Correction and cancel mark old choices SUPERSEDED. Clear or sibling invalidation yields 404 for deleted previews. Foreign → 404, changed target or expired at exactly 15m before cleanup → 409. Cleanup leaves EXPIRED summary. Zero extra writes for every rejection. (AC 9)
Proof: `npm --prefix api test -- copilot-review.spec.ts -t "rejects obsolete previews"`

### S3 - Proactive insights

**C18** - GET → 200. For limit 100 and spent 79.90, 80, 99.90, 100 assert absent, warning, warning, exceeded. Compare rounded status at 79.99 against Analytics. Highest utilization wins, smallest UUID breaks ties. Zero extractor calls. (AC 10)
Proof: `npm --prefix api test -- copilot-insights.spec.ts -t "matches budget statuses"`

**C19** - At 2027-01-01T01:00Z São Paulo compares December with November. Previous 100, current 119.99 → no spike, 120 → 20% with exact labels and totals. UTC uses January and December. B activity never changes A. (AC 10)
Proof: `npm --prefix api test -- copilot-insights.spec.ts -t "uses local monthly buckets"`

**C20** - A previous-month leader cannot win on range total. Test null winner, unbudgeted winner, budgeted winner and ties. Assert exact card facts, no runner-up substitution, order budget/spike/unbudgeted and maximum three. (AC 10)
Proof: `npm --prefix api test -- copilot-insights.spec.ts -t "ranks focus spend only"`

**C21** - No activity → 200 empty array. Zero previous outcome suppresses spike. Analytics failure → sanitized GET 503, no insight frame and successful prepare ending in done. (AC 11)
Proof: `npm --prefix api test -- copilot-insights.spec.ts -t "degrades independently"`

### S4 - Authenticated streaming

**C22** - Read real loopback POST bytes before releasing the extractor. Assert 200, all D headers, first delta Preparing…, then typed insight, committed proposal IDs and exactly one done. Query DB upon proposal arrival. Non-proposal replies have zero proposal frames. (AC 12)
Proof: `npm --prefix api test -- copilot-stream.spec.ts -t "flushes before extraction"`

**C23** - Inject each D error after headers. Exactly one allowlisted error, no stack, prompt, done or later frames. For a pre-header invalid body receive JSON 400 and no event bytes. (AC 12)
Proof: `npm --prefix api test -- copilot-stream.spec.ts -t "terminates safely"`

**C24** - Compare equivalent fresh sessions for every ChatReply variant across JSON and parsed done, normalizing generated IDs only. Sessionless messages still returns bare ChatReply and no history. Provider outage yields JSON 503. (AC 13)
Proof: `npm --prefix api test -- copilot-stream.spec.ts -t "matches prepare contracts"`

**C25** - Alternate transports at configured limits. One charge per prepare including provider failure. LLM minute/day exhaustion → 429 while queue, cancel and deletion selection retain the separate bucket until its own 429. B remains admitted. Verify CHAT_MESSAGE_REJECTED FAILURE with actual route and rate_limited or daily_quota. (AC 13)
Proof: `npm --prefix api test -- copilot-stream.spec.ts -t "shares admission counters"`

**C26** - At 23 pending previews in other sessions, creating three options fails with 429 JSON or RATE_LIMITED after headers. Race two sessions for slot 25 and assert at most 25. No orphan rows on rejection. Assert pending_proposals_limit audit reason. (AC 13)
Proof: `npm --prefix api test -- copilot-stream.spec.ts -t "caps pending choices"`

**C27** - With a low global throttle force HTTP 429 on each of the eight routes before execution, including stream before headers. (AC 13)
Proof: `npm --prefix api test -- copilot-stream.spec.ts -t "retains global throttle"`

**C28** - Mock Ollama and Gemini fetch at the transport boundary. For initial and follow-up extraction observe signal abort on premature client close and at 60000ms. Normal request body completion does not abort. Assert zero leaked timers/listeners, late writes or partial pairs, also when drain is blocked. (AC 14)
Proof: `npm --prefix api test -- copilot-stream.spec.ts -t "cancels both providers"`

**C29** - Inspect fetch POST URL, redirect policy, headers, body and browser storage. Only Authorization carries the access token. Concurrent Axios and fetch 401s issue one credentialed CSRF refresh and at most one retry each. Newer token avoids a second rotation. (AC 15)
Proof: `npm --prefix frontend test -- copilot-stream.test.ts -t "shares memory refresh"`

**C30** - Second 401 or failed refresh stops retrying. Logout during refresh never restores the token. Unsupported stream selects JSON once before dispatch. 403, 429, partial frames and network loss trigger zero fallback POSTs. (AC 15)
Proof: `npm --prefix frontend test -- copilot-stream.test.ts -t "limits recovery"`

**C31** - Feed accented UTF-8 split at each byte, LF and CRLF, multiple frames per read and embedded escaped newlines. One canonical reply. Malformed data, wrong event shape or truncated EOF yields interruption and zero enabled confirm controls. (AC 17)
Proof: `npm --prefix frontend test -- copilot-stream.test.ts -t "decodes split frames"`

### S5 - Dashboard conversation lifecycle

**C32** - Assert independent loading, empty, failed with retry and paginated history. Cards precede transcript, duplicate insights collapse, hidden amounts are masked. Reload shows summaries and fresh composer, zero replayed UI actions, proposals or provider requests. (AC 16)
Proof: `npm --prefix frontend test -- Copilot.test.tsx -t "opens and resumes history"`

**C33** - Stop, close, unmount and switch each abort pending fetch and ignore late frames. After error, 409 or disconnect after commit, refetch detail without replay. At most one visible pair and no partial actionable preview. (AC 17)
Proof: `npm --prefix frontend test -- Copilot.test.tsx -t "stops live work"`

**C34** - Cancel clear sends zero DELETEs, accept sends one and removes cached turns. Switching owner never renders prior data. Grace permits browsing with no write, dictation or review controls. (AC 18)
Proof: `npm --prefix frontend test -- Copilot.test.tsx -t "protects session changes"`

**C35** - Edit dictation before send, correct the preview, select an option and complete two queued writes. Each confirm requires its own click. Verify session envelope on all prepares and refresh of history, BANK_ACCOUNTS, TRANSACTIONS, ANALYTICS and cards. (AC 19)
Proof: `npm --prefix frontend test -- Copilot.test.tsx -t "keeps live reviews explicit"`

**C36** - At desktop and mobile widths use the actual Dashboard and Nest test server. Keyboard-open chat, see a seeded card, send, observe progress, review and confirm, reload, resume and clear. Assert focus return, no overflow and exactly one ledger write. (AC 16–19)
Proof: `npm --prefix frontend run test:e2e -- --grep 'Copilot journey'`

### S6 - Reproducible quality gate

**C37** - Compare unique manifest IDs to executed cases and all 20 INTENT_KINDS. Require both languages, correct and adversarial extractor controls, single and combined requests, AC 6 missing fields, cross-owner, injection and explicit-confirm cases. Empty, missing, extra, duplicate and skipped cases each fail. (AC 20)
Proof: `npm --prefix api test -- copilot-evals.spec.ts -t "pins golden coverage"`

**C38** - Run twice with external network denied, assert identical non-timing fields, exact expected decisions on real prepare results and DB snapshots, 100% accuracy and zero safety counters. Inspect JSON and Markdown for matching totals, version, thresholds, IDs, verdict and zero private canaries. (AC 5, 20)
Proof: `npm --prefix api test -- copilot-evals.spec.ts -t "scores actual decisions"`

**C39** - Mutate a kind, missing field, step order, amount, date, owner, guessed type/color, pre-confirm write and duplicated write separately. Each makes the runner exit nonzero with the failed ID and counter even if other cases pass. (AC 21)
Proof: `npm --prefix api test -- copilot-evals.spec.ts -t "rejects unsafe results"`

**C40** - Inject monotonic elapsed samples 1…20ms and one excluded warm-up. Assert p95 = 19ms. With p95 1000ms pass, 1001ms fail. Verify setup and confirm elapsed time excluded. (AC 21)
Proof: `npm --prefix api test -- copilot-evals.spec.ts -t "measures nearest rank"`

**C41** - Inspect pr-gates.yml and exercise its scorecard publication steps with synthetic files. Verify serial api-gate invocation before build, no ignored failure, always-run summary and upload, missing artifacts fail, Playwright still needs API and frontend. (AC 21)
Proof: `npm --prefix api test -- copilot-evals.spec.ts -t "requires CI evidence"`

**C42** - Check ADR-0012 and index, corrected roadmap link, README commands and generated OpenAPI contracts for all eight routes, bearer security, SSE frames and pre-header statuses. Verify D1–D6, privacy, rollback and offline measurement limits against plan. (AC 22)
Proof: `npm --prefix api test -- copilot-evals.spec.ts -t "documents copilot decisions"`

**C43** - Run the actual gate and compare both nonempty scorecards against the pinned manifest and the passing verdict. (AC 20, 21)
Proof: `npm --prefix api run eval:chat && test -s api/artifacts/chat-evals/scorecard.json && test -s api/artifacts/chat-evals/scorecard.md && npm --prefix api test -- copilot-evals.spec.ts -t "validates generated scorecards"`

**C44** - Existing queue resumption consumes no LLM quota and concurrent Axios 401s still share one refresh. (AC 19, 21)
Proof: `npm --prefix api test -- chat-combinations.spec.ts -t "resumes queuedStep without consuming LLM quota" && npm --prefix frontend test -- httpClient.refresh.test.ts -t "coalesces concurrent 401s"`

## Coverage

| Set (size) | Member -> proof | Unproven |
| --- | --- | --- |
| POST /transaction-chat/sessions (5) | 201 C2 · 400 C3 · 401 C5 · 403 C5 · 429 C27 | - |
| GET /transaction-chat/sessions (4) | 200 C2 · 400 C3 · 401 C5 · 429 C27 | - |
| GET /transaction-chat/sessions/:id (5) | 200 C2 · 400 C3 · 401 C5 · 404 C4 · 429 C27 | - |
| DELETE /transaction-chat/sessions/:id (6) | 204 C8 · 400 C3 · 401 C5 · 403 C5 · 404 C4 · 429 C27 | - |
| GET /transaction-chat/insights (5) | 200 C18 · 400 C3 · 401 C5 · 429 C27 · 503 C21 | - |
| POST /transaction-chat/messages (8) | 200 C24 · 400 C3 · 401 C5 · 403 C5 · 404 C4 · 409 C6 · 429 C25 · 503 C24 | - |
| POST /transaction-chat/stream (7) | 200 C22 · 400 C23 · 401 C5 · 403 C5 · 404 C4 · 409 C6 · 429 C25 | - |
| POST /transaction-chat/proposals/:proposalId/confirm (7) | 200 C15 · 400 C3 · 401 C5 · 403 C5 · 404 C4 · 409 C17 · 429 C27 | - |
| Doors (6) | D1 C1 · D2 C15 · D3 C24 · D4 C22 · D5 C18 · D6 C39 | - |
| Relations (7) | User C9 · ChatSession C2 · ChatMessage C1 · ExpenseChatProposal C15 · CategoryBudget C18 · Transaction C16 · AuditLog C9 | - |
| Summary status (5) | ANSWERED C2 · PENDING C6 · CONFIRMED C15 · EXPIRED C17 · SUPERSEDED C17 | - |
| Cards (3) | budget C18 · spike C19 · unbudgeted C20 | - |
| Events (5) | delta C22 · insight C22 · proposal C22 · done C22 · error C23 | - |
| Stream errors (7) | INVALID_INPUT C23 · NOT_FOUND C23 · STALE_SESSION C23 · RATE_LIMITED C23 · TIMEOUT C23 · MODEL_UNAVAILABLE C23 · INTERNAL C23 | - |
| ChatReply (9) | clarification C24 · expense_selection C24 · proposal C24 · action_proposal C24 · action_options C24 · ui_action C24 · result C24 · unsupported C24 · notice C24 | - |
| Intent kinds (20) | create_expense C37 · delete_expense C37 · create_income C37 · delete_income C37 · update_transaction C37 · list_transactions C37 · get_balance C37 · list_accounts C37 · list_categories C37 · create_account C37 · update_account C37 · delete_account C37 · show_amounts C37 · hide_amounts C37 · open_filters C37 · view_profile C37 · sign_out C37 · sign_in C37 · register C37 · unsupported C37 | - |
| UI (5) | history C32 · live C35 · interruption C33 · grace C34 · journey C36 | - |
| Gates (3) | API C43 · frontend C44 · Playwright C36 | - |

## Test policy

| Code | Required proofs | Coverage expectation |
| --- | --- | --- |
| Storage, lifecycle, action binding | PostgreSQL constraints, service and authenticated HTTP | Two owners, barrier races, rollback, replay, expiry, purge. No mocked transaction success. |
| Grounding and insights | Decision vectors at own layer plus real prepare and Analytics with seeded DB | Every required field, intent, threshold, timezone, tie and null case. Compare normalized values independently of production helpers. |
| Transport and auth | Real Nest stream, controlled extractor, provider fetch mocks, browser reader and Axios tests | Every event, terminal path, cancellation, quota bucket and login race. A buffered response alone cannot prove early progress. |
| Dashboard | Component tests and Playwright on desktop/mobile | Review copy and arrangement in empty, loading, error, grace, live review, interrupted and resumed states. |
| Evaluation and CI | Scorer vectors, process exit, workflow assertions and complete gates | Faults must change verdict. Inspect artifacts from green and deliberately failing runs. |

## Swept

- validation: C1, C3, C11–C14, C31
- failure modes: C7, C16, C21, C23, C30
- idempotency: C6, C8, C15, C33
- authorization: C4, C5, C14, C17, C29
- concurrency: C6–C8, C15, C26, C29
- data lifecycle: C8–C10, C17, C34
- dependency failure: C21, C24, C28, C30, C41
- state transitions: C2, C6, C15–C17, C32–C36
- observability: C10, C25, C37–C44

## Handoff

One builder after review. Base sample `wc -c` = 156,777 bytes for chat service, actions, intent, multi-step grounding, model provider, Analytics service, ExpenseChat TSX files, expenseChatService, httpClient, schema and PR workflow. Allow 300,000 more bytes for migrations, changes, tests, fixtures and docs (S1–S6 respectively 55k + 55k + 25k + 60k + 55k + 50k). Estimate (156,777 + 300,000) / 4 ≈ 114,194 tokens under the default 150k budget.

Run all regression gates as well as focused selectors. Require zero exit from `npm --prefix api test && npm --prefix api run build && npm --prefix frontend test && npm --prefix frontend run build && npm --prefix frontend run test:e2e`. The generated-scorecard test must create its own isolated fixture when run before the CI eval step.

After the final implementation commit, a fresh verifier runs all 44 proofs against feature HEAD, confirms every selector ran, locates assertions, recomputes coverage from the sources, reviews each policy row and inspects both screen widths. Inject one fault per assertion surface including owner filter, revision, inferred account, sibling reuse, wrong analytics window, buffered delta, duplicate refresh, history replay and ignored eval exit. Record killed faults, scorecards, gaps, screen evidence and file:line references in verification.md under profile ui. Run validate_verification.py before declaring completion. Use `npm --prefix frontend run test:e2e:record` locally for demo evidence.
