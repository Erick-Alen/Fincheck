# ADR-0008: Transcription & Chat DoS, Quota, OAuth Unlink Lock, and Update Amount Grounding (PR 1.4)

- **Status:** Accepted
- **Date:** 2026-12-31
- **Related Findings:** `M4`, `L5`, `L6`, `L7` in [Baseline Security Audit](../security/2026-12-28-baseline-audit.md)
- **Feature Spec:** [`.specs/features/chat-audio-dos-hardening/plan.md`](../../.specs/features/chat-audio-dos-hardening/plan.md)

## Context

The baseline security audit identified four DoS, concurrency, and chat-grounding gaps:

1. **M4 (Transcription DoS before quota & unbounded decoder):** `POST /transaction-chat/transcriptions` buffered up to 5 MiB uploads and spawned `gst-launch-1.0 decodebin` / `ffmpeg` before checking per-user rate limits or concurrency slots, and lacked both a decoder wall-clock timeout and a global concurrency semaphore.
2. **L5 (Concurrent OAuth unlink lockout race):** `UsersService.unlinkOAuthProvider` read `oAuthAccount` rows under `READ COMMITTED` without locking the `users` row, permitting two parallel `DELETE /users/me/connections/:provider` requests from a passwordless user to remove both remaining sign-in methods.
3. **L6 (Unmetered chat `prepare` paths & unbounded proposals):** `TransactionChatService.prepare` skipped per-user quota checks on `deleteExpenseId`, `queuedStep`, cancel, and draft-only paths, and did not cap active unconfirmed `expense_chat_proposals` rows per user.
4. **L7 (Ungrounded `update_transaction` amounts):** Single-step `update_transaction` forwarded model-extracted `amountCents` and `targetAmountCents` to `ChatActionsService.prepare` without verifying them against `statedAmountCents(message)`, breaking the Fincheck Chat invariant (*never infer missing transaction or account details*).

## Decision

1. **Pre-parse & pre-decode transcription admission (`M4`):**
   - `ChatTranscriptionService` acquires the per-user in-flight lock, minute/daily quota (`EXPENSE_CHAT_STT_ATTEMPTS_PER_MINUTE=6`, `EXPENSE_CHAT_STT_DAILY_LIMIT=120`), and global concurrency slot (`EXPENSE_CHAT_STT_MAX_CONCURRENT=4`) **before** `multer` upload parsing and **before** `decodeAndValidatePcm16k`.
   - Early `Content-Length` rejection (`413`) prevents buffering oversized payloads; MIME allowlist (`audio/webm`, `audio/mp4`) and magic-byte container signatures (`415`) reject disguised uploads.
   - `decodeAndValidatePcm16k` enforces a global decoder semaphore (`503` when saturated), a wall-clock timeout (`EXPENSE_CHAT_STT_DECODE_TIMEOUT_MS=10000`, `SIGKILL` + `504`), and container-scoped demuxers (`matroskademux` / `qtdemux` for GStreamer; `-f matroska` / `-f mp4` for `ffmpeg`).
   - `WhisperCppSpeechTranscriber` composes the caller `AbortSignal` with `AbortSignal.timeout(EXPENSE_CHAT_STT_TIMEOUT_MS)` (default `20000` ms) on `fetch`; `SherpaOnnxSpeechTranscriber` enforces the same socket timeout.
2. **Row-level serialization on OAuth unlink (`L5`):**
   - `UsersService.unlinkOAuthProvider` locks the caller's user row with `SELECT id, password FROM users WHERE id = $1::uuid FOR UPDATE` inside its Prisma transaction before reading `oAuthAccount` rows.
3. **Universal chat quota & pending proposal cap (`L6`):**
   - `TransactionChatService.prepare` meters **all** entry paths against per-minute (`EXPENSE_CHAT_MESSAGES_PER_MINUTE=10`) and daily (`EXPENSE_CHAT_MESSAGES_PER_DAY=200`) limits.
   - `assertPendingProposalCap` bounds active unconfirmed `expense_chat_proposals` rows per user (`EXPENSE_CHAT_MAX_PENDING_PROPOSALS=25`), returning `429` when exceeded.
4. **Grounded transaction update amounts (`L7`):**
   - `groundUpdateTransactionAmounts` verifies `update_transaction` `targetAmountCents` and `amountCents` (and `delete_income` `amountCents`) against `statedAmountCents(message)`, stripping ungrounded model hallucinations.
5. **PII-free audit logging:**
   - Security/DoS rejections emit `CHAT_TRANSCRIPTION_REJECTED` and `CHAT_MESSAGE_REJECTED` to `audit_logs` with only `{ reason, route }` metadata (no audio, filenames, transcripts, or chat messages).

## Consequences

- Corrupt or parallel audio uploads cannot bypass per-user quotas or exhaust decoder CPU/memory.
- Stalled decoder processes and unresponsive upstream STT servers terminate cleanly with `504` / `503`.
- Passwordless users cannot be locked out by concurrent OAuth unlink requests.
- Every chat `prepare` path is rate-limited and proposal table growth per user is bounded.
- Model-hallucinated amounts on single-step transaction updates are rejected before preview generation.
