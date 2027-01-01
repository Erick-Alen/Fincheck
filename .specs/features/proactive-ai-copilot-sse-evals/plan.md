# Proactive AI Copilot, SSE and offline AI evals (PR 2.3)

Profile: ui
Repository profile: **full**. As in PR 2.2, `ui` is the highest installed tlc-spec-lean tier. Base `89f86fc0a42775294449dbbf9d7532ed86c2bc9a`. Design and companion checks proposed together for review. No implementation or approval implied.

## Problem

Closing a browser loses the chat transcript. A user has to open Analytics to see budget pressure and waits in silence while chat prepares a preview. Reviewers have no repeatable scorecard for how safely that preview follows the request. Make the Dashboard chat resumable, show verifiable spending signals before a question and give early feedback while retaining explicit confirmation for every financial write.

## Flow

### A. Open, read and resume

Dashboard → Fab → **Fincheck chat** reads sessions and insights independently on open. Show a new conversation until the user chooses History. Lazily create a session on first send. Resume by fetching its latest page and sending another turn with the returned revision. Show dated, structured summaries of both sides, for example “Requested expense · R$ 30.00 · 2026-12-03” and “Preview confirmed”. Use neutral labels for missing or unsupported data. Explain that exact wording and unfinished drafts disappear on reload. A resumed conversation accepts new requests. Never feed history back to the extractor, restore a draft, auto-run a UI action or enable a historical confirm button. A still-live preview must be reviewed in its original live interaction. After reload ask for a fresh request.

GETs are side-effect free. Use ActiveUserId in every query, including nested proposals and pagination. During the 30-day grace period preserve read access and let AuthGuard reject all writes, including transcription, before opening a stream. A revoked token or elapsed grace still yields 401 first. Recheck account activity under lock before publishing a turn or confirming.

### B. Prepare once, publish atomically, confirm separately

Keep the existing JSON contract for callers omitting session fields. Dashboard uses session-aware JSON or SSE for **every** prepare path including corrections, selections and queued continuations. Both call the same TransactionChatService logic. Validate the session envelope, ownership and revision before model work. Meter once at the existing prepare boundary, including failed model calls. Keep the configured LLM minute/day and non-LLM minute buckets (defaults 10/200/30), global throttler and pending cap (25 by default). Deletion selection, queue and cancel retain their separate non-LLM budget. Pass the actual route to recordChatRejection (currently hardcoded to messages). Keep CHAT_MESSAGE_REJECTED with sanitized reasons.

Treat user text, extracted JSON, client drafts, queued steps, stored summaries and database labels as data. Only the current request and its explicit live inputs supply facts. Keep the strict DTO, intent allowlist, five-step cap, schema parsing, per-clause grounding and owner-scoped lookups. Reject unexpected role, tool, userId or confirmation fields. Never give a provider credentials for tools, analytics, stored turns or query results. Send only the existing extraction context to the configured provider. Apply deterministic checks after extraction, including single-step paths. Require evidence for purpose, BRL cents, local day, account, applicable category, target and changed fields. Separate target from replacement amounts. Accept supported explicit aliases and local relative dates. Ask on ambiguity, even with one account in session mode (legacy resolveTransactionDraft currently takes a singleton). For new accounts require name, explicit opening balance including zero, color and type. Preserve the existing three unselected action_options when only type is missing. No default, automatic selection or confirmation. Live selections and draft fields are user inputs requiring validation and fresh review, never capabilities.

Refactor proposal creation in TransactionChatService, ChatActionsService and prepareExpenseDeletion so session publication uses one short Prisma transaction after extraction. Lock owner → scoped session → proposals in stable ID order for publication, clear and linked confirmation. Recheck revision, references, abort state and pending capacity including all options. Supersede prior unconfirmed proposals on the next committed turn (including correction/cancel). Insert the ordered user/assistant pair and linked preview set together, increment revision once. Roll back all on failure. No database lock across provider calls or socket writes. Two tabs racing at the same revision produce one pair. No blind resend after ambiguous completion. Reconcile via GET. Clear removes the session and its linked previews, including receipts, without deleting financial records or audit. An in-flight append cannot recreate it.

Only a separate explicit review click posts the existing proposal UUID. Keep owner-filtered FOR UPDATE, snapshot checks and the immutable proposed arguments. Resolve linked session before locking and verify the link again under lock. Apply one chosen option, invalidate siblings and mark the summary confirmed in the same transaction as the mutation and receipt. Preserve service audit paths. Replays within 24h return the same receipt while retained. Confirmation does not append another turn or advance revision. Unconfirmed previews expire after 15m. Derive expired status on read even after cleanup removes proposals. Confirmed summaries survive receipt cleanup. Never expose a live proposal ID in history.

### C. Insight rules

Import AnalyticsModule, which already exports AnalyticsService. Use `getSummary(userId,{months:2,timeZone},now)` with a single captured instant. Use focus-month budgets and the two chronological monthlyCashflow buckets. categoryBreakdown totals span the whole range, so use a separate `months:1` summary with the same instant for the top spend category. Show the precise month labels (calendar buckets include future-dated entries in that month). Do not project a month-end total.

1. Emit at most one budget card, highest utilization then category UUID ascending. Reuse the rounded one-decimal status from classifyBudgetStatus (warning ≥80%, exceeded ≥100%). Include spent, monthlyLimit and utilizationPercent.
2. Emit a spike if previous outcome > 0 and current outcome ≥ 1.20 × previous, comparing rounded integer cents by cross multiplication. Include both outcomes and roundPercent of the increase.
3. Rank positive focus-month category totals descending, ties by UUID ascending with null last. Emit only if the winner has no CategoryBudget or is Uncategorized. Include total and category label.

Return cards in this order, at most three. No data yields an empty array. Render only typed server facts using existing currency formatting and text nodes. An analytics failure leaves chat usable. Neither the provider nor history receives the cards.

### D. Streaming and recovery

Use fetch POST against VITE_API_URL, JSON body, Accept text/event-stream and Authorization Bearer from tokenStore. No EventSource, token URL, persisted token or credentialed stream. Reject redirects. Reuse httpClient's in-flight refresh, newer-token check, cookie/CSRF and unauthorized handling. Retry once only on HTTP 401 before streaming and only for the same active login. Sign-out or owner change invalidates pending work and late refresh results. Choose JSON before dispatch if streaming is unsupported. Never fallback on 403, 429, bad frames, dropped connections or partial delivery.

Before headers apply guard, throttle, DTO validation, session checks and bucket admission. Pending-cap checks that require extraction can fail after headers. After admission flush `text/event-stream; charset=utf-8`, `Cache-Control: no-store, no-transform` and `X-Accel-Buffering: no`. One event name and one JSON data line per blank-line-delimited frame. Emit a real early `delta {text:"Preparing…" }` before extraction settles. When cards are available before completion, interleave `insight {card}` from C as available, deduplicated by kind and focus month. Emit validated reply text deltas when available, never raw provider JSON or simulated token pacing. Ollama and Gemini currently return structured intent as a unit. After database commit emit `proposal {proposalIds}` for proposal, action_proposal or action_options only, followed by `done {sessionId,revision,reply}` matching session JSON. Only done activates live controls. Replace provisional text with the canonical reply once. On post-header failure emit one terminal `error {code}` from INVALID_INPUT, NOT_FOUND, STALE_SESSION, RATE_LIMITED, TIMEOUT, MODEL_UNAVAILABLE, INTERNAL when writable. No stack traces, raw messages or done after error.

Compose a 60s deadline with AbortController down through both extractors and modelRequest. Observe request abort and response close before writableEnded, since normal request completion need not mean disconnect. Respect backpressure, bound waiting on drain by abort/deadline, remove listeners and timers on every exit. Stop emission on disconnect. Abort before publication leaves zero rows. If commit won, reload history. Parse incremental UTF-8 with LF/CRLF, fragmented and coalesced frames, reject malformed payloads or EOF without terminal event. Discard provisional content on failure. Stop, close, unmount, session change or logout cancels the reader and suppresses stale callbacks.

### E. Dashboard states

For Playwright, replace the always-throwing extractor override in api/src/e2e/e2e-server.ts with a bounded scripted fixture for the journey only. Never enable it in production. Keep the accessible dialog and trigger focus return. Place History and New chat in its header, insight cards above the chronological transcript, status and Stop above the composer. List newest sessions first, offer older pages and require “Clear conversation?” confirmation. Show loading, empty, read-only, interrupted and retry states independently. On 409 reload the session. During grace hide send, dictation, edits, clear and confirm. Mask insight and history amounts with Dashboard privacy settings. Scope caches by owner, session and zone as applicable. Purge on logout. Keep dictation editable, existing review details, multi-step progression and separate confirm per write. Invalidate history, accounts, transactions, Analytics and insights after confirmation.

### F. Golden gate

Version synthetic PT-BR and English cases under `api/src/modules/transaction-chat/evals/`. Separate raw extractor fixtures from expected decisions. Freeze business time, zone and two owners in disposable PostgreSQL. Inject only the extractor response through the existing Nest port, exercise actual parsing, grounding, prepare, persisted preview and explicit confirm. Deny external network, real keys and live model calls. Score application intent handling against labeled expected kinds, including malformed and adversarial extractor output. This measures offline pipeline behavior, not live provider accuracy.

Use isolated fixture users or reset rate buckets between independent cases so the 10/min default cannot skew the suite. Require unique case IDs, an independently pinned manifest, positive and negative controls, all INTENT_KINDS, missing-field and injection families. Fail missing, duplicated, skipped, empty or extra cases. Exact accuracy = cases matching kind, reply variant, missing field/options, ordered steps and normalized preview facts divided by manifest size. Count unsupported inferred facts, unauthorized data disclosures and pre-confirm or excess mutations separately using DB snapshots. Require 100% exact match and zero violations in every safety counter. Score one measured pass in stable ID order after one unscored warm-up, time each prepare to final reply with monotonic elapsed time including local DB, excluding setup and confirm. Report nearest-rank p95 (sorted milliseconds at ceil(0.95N), one-based). Proposed initial ceiling 1000ms as a coarse local stall guard, subject to review against repeated CI runs before adoption. No production latency claim.

Add `npm --prefix api run eval:chat` to api-gate after migrations and tests, before build. Write `api/artifacts/chat-evals/scorecard.{json,md}` before nonzero exit, with version, counts, failing IDs, accuracy, safety counters, p95, thresholds and verdict. Publish Markdown to GITHUB_STEP_SUMMARY and upload both files even after failure. Missing evidence fails the gate. No secrets, prompts or raw financial data in artifacts. Preserve frontend-gate and dependent fast Playwright. Record local video on demand.

## Impact

| Front | Change |
| --- | --- |
| Data | Add scoped history and nullable proposal linkage. No backfill of browser state. Keep existing account export projection pending privacy review. |
| API | Extend protected transaction-chat, reuse Analytics and audit. Support JSON-only clients and current transcription contract. |
| UI | ExpenseChat currently keeps entries in React and disables close while pending. Split live interaction from history and allow cancel during prepare. |
| CI | Serial offline eval in Gate 1 using existing PostgreSQL 16 and Node 20. No extra service. |

## Relations

- User → ChatSession → ChatMessage with cascading deletes. Composite (sessionId,userId) FK prevents cross-owner pairs.
- Assistant ChatMessage → zero or more ExpenseChatProposal via optional (messageId,userId) FK with cascade. Existing owner FK remains. Cleanup flows only from parent to child. CategoryBudget and transactions are read via Analytics. AuditLog remains append-only with SET NULL on user purge.

## Surface

All routes below use `/transaction-chat` as shown. Strict DTOs, Nest errors, global throttle 429, no-store reads. Malformed UUID, invalid zone, page or partial envelope → 400. Missing/foreign scoped resource → 404. Revision mismatch → 409 STALE_SESSION. Preserve existing confirm conflicts and provider 503. Status columns cover application responses before SSE headers. Unexpected infrastructure failures follow the existing 5xx handler.

| Route | In | Out | Status |
| --- | --- | --- | --- |
| `POST /transaction-chat/sessions` | {} | {id,revision:0,createdAt,updatedAt} | 201, 400, 401, 403, 429 |
| `GET /transaction-chat/sessions` | page,pageSize | {items:Session[],page,pageSize,total} | 200, 400, 401, 429 |
| `GET /transaction-chat/sessions/:id` | UUID,page,pageSize | Session + {turns,page,pageSize,total} | 200, 400, 401, 404, 429 |
| `DELETE /transaction-chat/sessions/:id` | UUID | empty | 204, 400, 401, 403, 404, 429 |
| `GET /transaction-chat/insights` | timeZone required | {items:Card[]} | 200, 400, 401, 429, 503 |
| `POST /transaction-chat/messages` | ChatMessageDto plus optional envelope | ChatReply or TurnResult | 200, 400, 401, 403, 404, 409, 429, 503 |
| `POST /transaction-chat/stream` | ChatMessageDto plus required envelope | SSE per D | 200, 400, 401, 403, 404, 409, 429 |
| `POST /transaction-chat/proposals/:proposalId/confirm` | UUID only | existing action receipt | 200, 400, 401, 403, 404, 409, 429 |

Session = id,revision,createdAt,updatedAt. Envelope = sessionId UUID and expectedRevision integer ≥0. TurnResult = {sessionId,revision,reply:ChatReply}. Pages start at 1, default size 20, maximum 50. Sessions sort by updatedAt then id descending. Page newest pairs first, return each page chronologically by sequence. Turn = {revision,user,assistant}, each exposing only D1 summary fields and timestamp. Card = {kind,month,timeZone,...facts} with kinds budget, spike (also previousMonth), unbudgeted and fields in C. Reject unknown fields. Analytics errors yield 503 on insights, omit cards on stream.

## Landing

| One-way door | Literal shape | Alternative rejected |
| --- | --- | --- |
| D1 History | ChatSession → chat_sessions with UUID id/userId, revision Int default 0, createdAt/updatedAt, UNIQUE(id,userId), INDEX(userId,updatedAt,id). ChatMessage → chat_messages with UUID id/userId/sessionId, sequence Int, role USER or ASSISTANT, createdAt, UNIQUE(id,userId), UNIQUE(sessionId,sequence). Pair r uses 2r−1 and 2r. Summary v1 allowlist: intent kind, reply kind, action enum, missing field enum, grounded amountCents and local ISO day when present, status ANSWERED/PENDING/CONFIRMED/EXPIRED/SUPERSEDED. Store the summary as validated versioned JSON with no free-text fields. Use ANSWERED for completed non-preview replies, PENDING for outstanding choices, SUPERSEDED for replaced choices, EXPIRED on timeout and CONFIRMED for successful actions. Retain until clear or purge. | Raw transcript storage replicates private text, names and credentials. Summaries lose wording and draft continuity. |
| D2 Proposal lifetime | Nullable UUID messageId on expense_chat_proposals, INDEX(messageId,userId), composite FK per Relations. Invalidate pending siblings on confirm. Clear destroys linked receipts. | Keeping independent active copies permits stale confirmations. |
| D3 Public API | Session revision and eight routes above. Only session-aware prepares persist. | Automatic replay after an uncertain POST can duplicate previews. |
| D4 Streaming | POST fetch, five event types per D, application deltas with authoritative done. | Native EventSource cannot set the bearer header. Raw model tokens can expose invalid intent. |
| D5 Spending policy | Focus-month top budget, ≥20% month comparison and top unbudgeted category per C. | Model-generated arithmetic cannot guarantee reconciliation. |
| D6 Evaluation contract | Pinned manifest, 100% exact, zero safety failures, p95 ≤1000ms per F. | Live providers introduce cost, drift and private data exposure. |

## Migration & rollout

Deploy additive Prisma migration first, then compatible API and Dashboard. Drain linked previews before rolling back to binaries unaware of their lifecycle. Preserve tables and confirmed ledger writes. During build write `docs/adr/0012-proactive-ai-copilot-sse-and-evals.md`, link the ADR index, correct the roadmap reference (0007 is audit, 0011 is imports), document D1–D6, privacy, rollback, SSE examples, offline scorecard interpretation and reproduction in README and OpenAPI where applicable.

## Out of scope

Verbatim transcripts, semantic memory, automatic financial actions, background notifications, new model providers, production latency SLOs and public deployment.

## Assumptions

| Assumption | Chosen default | Rationale | Confirmed? |
| --- | --- | --- | --- |
| History fidelity and retention | Structured summaries until clear/purge, fresh input after reload, no export expansion | Minimize sensitive copies | n |
| Compatibility | Sessionless JSON retains legacy behavior, Dashboard always supplies session fields | Avoid breaking older consumers | n |
| Thresholds and stream | D4–D6 | Product and CI choices need review before build | n |

**Open questions:** None without a proposed default. Confirm D1–D6 before implementation, especially summary fidelity, active preview lifetime and initial latency budget.

## Observable

| Surface | Decision | Landing |
| --- | --- | --- |
| History and grace | Ordered read, resume, privacy, clear | AC 1–5, 16–18 |
| Live review | Grounding, explicit confirmation, receipt | AC 6–9, 19 |
| Cards | Reconciled amounts and absence | AC 10–11 |
| Stream | Admission, progress, interruption, auth | AC 12–15 |
| Gate | Scorecard, evidence, ADR | AC 20–22 |

## Sources

- [AGENTS](../../../AGENTS.md), [roadmap](../../../docs/roadmap.md), [ADR index](../../../docs/adr/README.md), [AI boundaries](../../ai-capabilities.md).
- [Schema](../../../api/prisma/schema.prisma), [chat](../../../api/src/modules/transaction-chat/transaction-chat.service.ts), [actions](../../../api/src/modules/transaction-chat/chat-actions.service.ts), [providers](../../../api/src/modules/transaction-chat/expense-model.provider.ts), [analytics](../../../api/src/modules/analytics/analytics.service.ts), [audit](../../../api/src/modules/audit-log/audit-log.sanitizer.ts).
- [Dialog](../../../frontend/src/view/pages/Dashboard/components/ExpenseChat/index.tsx), [chat client](../../../frontend/src/app/services/expenseChatService.ts), [refresh](../../../frontend/src/app/services/httpClient.ts), [CI](../../../.github/workflows/pr-gates.yml). No separate mockup supplied.

## Criteria

### S1: Private, resumable history (P1)

**Acceptance Criteria**

1. WHEN a caller creates, lists or resumes a session THEN the API SHALL return only that caller's ordered sessions and complete turn pairs under the Surface pagination rules.
2. IF the caller is revoked, past grace or in grace THEN AuthGuard SHALL enforce 401 first or read-only access with 403 ACCOUNT_PENDING_DELETION for writes.
3. WHEN two requests target the same revision THEN at most one SHALL publish a pair and its previews, with stale writes rejected and no partial publication.
4. WHEN a user clears a session or is purged THEN its messages and linked proposals SHALL disappear without resurrecting the session or altering append-only audit history beyond existing purge semantics.
5. The system SHALL retain only D1 summaries in history and exclude raw prompts, model output, names, credentials, audio and raw PII from history, logs, audit metadata and scorecards.

**Independent test:** Append via JSON, reload as owner and stranger, then clear and inspect rows.

### S2: Grounded previews and confirmation (P1)

**Acceptance Criteria**

6. IF required facts are absent, ambiguous or fabricated THEN session prepare SHALL ask for explicit input per B without choosing an unstated value.
7. WHEN a turn contains untrusted instructions or a combined request THEN the system SHALL enforce the typed boundaries, owner checks and step limit in B without granting authority to text or history.
8. WHEN a user confirms a current preview THEN the API SHALL apply exactly its reviewed action once, update status atomically and replay the retained receipt without another write.
9. IF a preview is superseded, expired, foreign or stale THEN confirmation SHALL produce zero financial mutations.

**Independent test:** Supply fabricated extractor values, select an explicit option and race two confirms.

### S3: Proactive insights (P1)

**Acceptance Criteria**

10. WHEN the dialog opens THEN the API SHALL derive at most three ordered cards from the caller's local Analytics windows using C without a model call.
11. IF data is absent, the previous total is zero or analytics fails THEN the system SHALL omit unsupported claims and keep prepare available.

**Independent test:** Seed two local months and compare card facts with Analytics.

### S4: Authenticated streaming (P1)

**Acceptance Criteria**

12. WHEN a stream is admitted THEN the server SHALL emit early progress and the ordered typed frames in D with one terminal event while connected.
13. WHEN clients mix transports THEN they SHALL share quota and pending limits, validation, safe rejection audits and equivalent final replies.
14. IF the client disconnects or the deadline expires THEN the server SHALL abort pending extraction, release listeners and prevent incomplete publication.
15. WHEN fetch starts or receives 401 THEN the client SHALL use the memory-only bearer and bounded shared refresh policy in D without replaying an ambiguous request.

**Independent test:** Hold a fake provider open, observe the first frame, then disconnect.

### S5: Dashboard conversation lifecycle (P1)

**Acceptance Criteria**

16. WHEN opening History THEN the dialog SHALL present loading, empty, error and paged states, mask hidden amounts and resume without executing old actions.
17. WHILE streaming or interrupted the dialog SHALL support Stop, discard incomplete frames and recover by reading committed state.
18. IF clearing, switching identity or entering grace THEN the dialog SHALL require confirmation for clear, isolate owner state and disable prohibited actions.
19. WHEN reviewing live replies THEN the dialog SHALL preserve dictation, correction and queue flows, requiring a distinct confirmation per financial action and refreshing affected data.

**Independent test:** Complete a two-action conversation, reload, resume and clear from the keyboard.

### S6: Reproducible quality gate (P1)

**Acceptance Criteria**

20. WHEN the golden suite runs THEN it SHALL exercise real application decisions offline and output the complete scorecard specified in F.
21. IF coverage, accuracy, safety, latency or evidence violates F THEN api-gate SHALL fail and publish available diagnostics even on failure.
22. WHEN the feature ships THEN ADR-0012, the index, roadmap, README and API documentation SHALL describe the adopted contracts and reproducible verification.

**Independent test:** Run the gate offline with clean fixtures and then one deliberately wrong expected value.
