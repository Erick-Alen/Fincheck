# ADR-0012: Proactive AI Copilot History, Authenticated SSE Streaming, and Offline AI Evals

- **Status:** Accepted
- **Date:** 2027-01-01
- **PR:** 2.3 — Proactive AI Copilot + SSE Streaming + CI AI Evals
- **Spec:** [plan.md](../../.specs/features/proactive-ai-copilot-sse-evals/plan.md) · [checks.md](../../.specs/features/proactive-ai-copilot-sse-evals/checks.md)

## Context

Fincheck Chat previously kept conversation state only in React memory, losing transcripts on page reload, requiring users to open Analytics separately for budget alerts, and providing no incremental progress feedback while model extraction ran. In addition, PR reviews had no repeatable offline quality gate to prove grounding invariants, prompt-injection containment, and zero pre-confirm mutations.

## Decisions

### D1 — Privacy-Minimized Structured History (`chat_sessions`, `chat_messages`)
- Added `chat_sessions` (`id`, `user_id`, `revision`, `created_at`, `updated_at`, `UNIQUE(id, user_id)`, `INDEX(user_id, updated_at, id)`) and `chat_messages` (`id`, `user_id`, `session_id`, `sequence`, `role`, `summary`, `created_at`, `UNIQUE(id, user_id)`, `UNIQUE(session_id, sequence)`), with composite `(session_id, user_id)` foreign key and `ON DELETE CASCADE`.
- Each turn revision `r` occupies sequences `2r - 1` (USER) and `2r` (ASSISTANT).
- History stores only validated `ChatSummaryV1` JSON (`version`, `intentKind`, `replyKind`, `action`, `missingField`, `amountCents`, `localDate`, `status` ∈ `ANSWERED | PENDING | CONFIRMED | CANCELLED | EXPIRED | SUPERSEDED`). Free-text prompts, model outputs, account/category names, credentials, audio, and raw PII are excluded.
- Rejected alternative: verbatim transcript storage, which replicates private text and credentials and widens data-minimization scope.

### D2 — Proposal Lifecycle Linkage
- Added nullable `message_id` on `expense_chat_proposals` with `INDEX(message_id, user_id)` and composite FK `(message_id, user_id) -> chat_messages(id, user_id) ON DELETE CASCADE`. Legacy sessionless proposals remain valid with `message_id = NULL`.
- Session turn publication runs in one short Prisma transaction after extraction, locking owner → scoped session → proposals in stable ID order, rechecking account activity, revision, abort state, and pending proposal cap, superseding prior `PENDING` summaries and deleting their unconfirmed proposals, and incrementing `revision` once.
- Confirmation resolves the linked session before locking, applies the reviewed mutation once, invalidates pending sibling options, and updates the assistant summary status to `CONFIRMED` atomically. `EXPIRED` is derived on read even after cleanup removes expired proposals; confirmed summaries survive 24h receipt cleanup.

### D3 — Public API & Grace Period
- Exposed eight authenticated routes under `/transaction-chat`: `POST /sessions`, `GET /sessions`, `GET /sessions/:id`, `DELETE /sessions/:id`, `GET /insights`, `POST /messages` (legacy bare `ChatReply` when session envelope omitted; `TurnResult` when supplied), `POST /stream` (requires session envelope), and `POST /proposals/:proposalId/confirm`.
- `AuthGuard` enforces `401` for revoked tokens / elapsed grace first, allows read-only `GET`s during the 30-day deletion grace period, and rejects all five write routes plus transcription with `403 ACCOUNT_PENDING_DELETION` before SSE headers or provider calls.

### D4 — Authenticated `fetch()` SSE Streaming
- Uses `fetch` `POST /transaction-chat/stream` with `Authorization: Bearer <token>` from in-memory `tokenStore`, `redirect: 'error'`, `credentials: 'omit'`, and shared `httpClient` single-flight refresh with auth-epoch invalidation on logout. Never uses `EventSource` or query-string tokens.
- Server flushes `text/event-stream; charset=utf-8`, `Cache-Control: no-store, no-transform`, and `X-Accel-Buffering: no` after admission, emits `delta`, `insight`, `proposal`, `done`, or allowlisted terminal `error` frames, composes a 60s deadline with `AbortController` down through Ollama and Gemini `fetch` calls, and stops emission cleanly on disconnect.

### D5 — Deterministic Proactive Spending Insights
- `CopilotInsightsService` imports `AnalyticsModule` and computes up to three ordered cards (`budget`, `spike`, `unbudgeted`) using a single captured instant with `AnalyticsService.getSummary(userId, { months: 2, timeZone }, now)` and `{ months: 1, timeZone }` — zero LLM calls, exact integer-cent cross multiplication for ≥20% spikes, and independent degradation (503 on `GET /insights`, omitted on stream).

### D6 — Offline Golden AI Evals Gate
- Versioned synthetic PT-BR and English cases under `api/src/modules/transaction-chat/evals/` with an independently pinned `manifest.json` covering all 20 `INTENT_KINDS`, missing-field grounding, combined steps, cross-owner isolation, prompt injection, adversarial extractor output, and explicit confirmation.
- Runs offline against disposable PostgreSQL with external network denied via `npm --prefix api run eval:chat` in Gate 1 (`api-gate`) — bootstrapping a deterministic offline test `JWT_SECRET` when unset without touching production runtime — requiring 100% exact accuracy, 0 ungrounded inferences, 0 unauthorized disclosures, 0 pre-confirm/excess mutations verified via a full row-level SHA-256 state digest and diff across `transactions`, `bank_accounts`, and `category_budgets` (detecting in-place updates and offsetting insert+delete writes), and nearest-rank p95 ≤ 1000ms (local stall guard, not a production latency SLO).
- Writes `api/artifacts/chat-evals/scorecard.{json,md}` before nonzero exit, publishes Markdown to `GITHUB_STEP_SUMMARY`, and uploads both artifacts even on failure.

## Privacy & Rollback Notes
- **Privacy:** D1 summaries, logs, audit metadata (`CHAT_MESSAGE_REJECTED` with actual route and sanitized reason), and eval scorecards never store raw prompts, model outputs, credentials, audio, or PII.
- **Rollback:** The Prisma migration is purely additive (`chat_sessions`, `chat_messages`, nullable `expense_chat_proposals.message_id`). Drain active linked previews before rolling back application binaries; confirmed ledger writes and append-only `audit_logs` are preserved.
