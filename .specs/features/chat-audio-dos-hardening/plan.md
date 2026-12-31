# Transcription & Chat DoS + Quota Hardening (PR 1.4)

Profile: light
Findings: `M4`, `L5`, `L6`, `L7` in [`docs/security/2026-12-28-baseline-audit.md`](../../../docs/security/2026-12-28-baseline-audit.md)
Roadmap row: **1.4** in [`docs/roadmap.md`](../../../docs/roadmap.md)
Companion ADR: `docs/adr/0008-chat-audio-dos-and-quota-hardening.md`

## Problem

Four security and reliability gaps remain across Fincheck's audio transcription, transaction-chat, and OAuth unlink flows:

1. **M4 (Transcription pre-quota DoS & unbounded decoder):** `POST /transaction-chat/transcriptions` currently parses up to 5 MiB into memory (`multer`) and spawns `gst-launch-1.0 decodebin` / `ffmpeg` **before** checking the caller's per-user concurrency lock or rate limit. Furthermore, `runDecoder` has no wall-clock timeout and no global concurrency semaphore, allowing parallel or corrupt uploads to exhaust CPU, memory, and process slots.
2. **L5 (Parallel OAuth unlink lockout race):** `UsersService.unlinkOAuthProvider` reads `oAuthAccount` rows under PostgreSQL `READ COMMITTED` without locking the `users` row, allowing two concurrent `DELETE /users/me/connections/:provider` requests from a passwordless user to remove both remaining providers.
3. **L6 (Unmetered chat `prepare` paths & unbounded proposals):** `TransactionChatService.prepare` only consumes per-user quota on the LLM `message` path, skipping `deleteExpenseId`, `queuedStep`, cancel phrases, and draft-only option selections. Unconfirmed `expense_chat_proposals` rows have no per-user cap.
4. **L7 (Ungrounded `update_transaction` amounts):** Single-step `update_transaction` passes model-extracted `amountCents` and `targetAmountCents` to `ChatActionsService.prepare` without verifying them against `statedAmountCents(message)`, violating the Fincheck Chat invariant (*never infer missing transaction or account details*).

## Scope & Controls

### 1. Audio Upload & Transcription Hardening (`M4`)
- **Admission before buffering/decoding:** `ChatTranscriptionService.transcribe` acquires the per-user in-flight lock, per-user minute/daily quota (`EXPENSE_CHAT_STT_ATTEMPTS_PER_MINUTE=6`, `EXPENSE_CHAT_STT_DAILY_LIMIT=120`), and global concurrency slot (`EXPENSE_CHAT_STT_MAX_CONCURRENT=4`) **before** `parseAudioUpload` and **before** `decodeAndValidatePcm16k`.
- **Upload byte & MIME/magic-byte bounds:** Reject requests whose `Content-Length` exceeds `MAX_AUDIO_BYTES + 64 KiB` early (`413`), enforce multer `fileSize` (`EXPENSE_CHAT_STT_MAX_AUDIO_BYTES`, default `5 MiB`), and validate MIME (`audio/webm`, `audio/mp4`) + container magic-byte signatures (`415` on mismatch/disguised payloads).
- **Decoder timeout, semaphore & demuxer scoping:** `decodeAndValidatePcm16k` enforces a global decoder semaphore (`EXPENSE_CHAT_STT_MAX_CONCURRENT=4`), a wall-clock timeout (`EXPENSE_CHAT_STT_DECODE_TIMEOUT_MS=10000`) that `SIGKILL`s stalled decoder processes and returns `504 Gateway Timeout`, and container-scoped GStreamer demuxers (`matroskademux` for WebM, `qtdemux` for MP4) instead of unrestricted `decodebin`.
- **Upstream STT timeout:** `WhisperCppSpeechTranscriber` composes the caller `AbortSignal` with `AbortSignal.timeout(EXPENSE_CHAT_STT_TIMEOUT_MS)` (default `20000` ms) on `fetch`; `SherpaOnnxSpeechTranscriber` enforces the same wall-clock timeout on the WebSocket socket; `ChatTranscriptionService` aborts and returns `503` cleanly without hanging.

### 2. Chat Quota, Proposal Bounds & Update Amount Grounding (`L6`, `L7`)
- **Universal `prepare` quota (`L6`):** `TransactionChatService.prepare` enforces per-user minute (`EXPENSE_CHAT_MESSAGES_PER_MINUTE=10`) and daily (`EXPENSE_CHAT_MESSAGES_PER_DAY=200`) quotas across **all** entry paths (`message`, `deleteExpenseId`, `queuedStep`, cancel phrases, and draft-only selections).
- **Pending proposal cap (`L6`):** Before creating new `expense_chat_proposals` rows, enforce a per-user active unconfirmed proposal limit (`EXPENSE_CHAT_MAX_PENDING_PROPOSALS=25`), rejecting excess requests with `429`.
- **Update amount grounding (`L7`):** In `TransactionChatService.prepareSingleMessageIntent`, ground `update_transaction` `targetAmountCents` and `amountCents` (and `delete_income` `amountCents`) against `statedAmountCents(message)` so model-hallucinated amounts are stripped and never applied.

### 3. OAuth Unlink Row Lock (`L5`)
- Inside `UsersService.unlinkOAuthProvider`'s Prisma transaction, execute `SELECT id, password FROM users WHERE id = $1::uuid FOR UPDATE` before reading `oAuthAccount` rows so concurrent unlink requests for the same user serialize and cannot bypass the anti-lockout invariant.

### 4. PII-Free Audit Trail
- Record `CHAT_TRANSCRIPTION_REJECTED` and `CHAT_MESSAGE_REJECTED` in `audit_logs` (best-effort, strictly PII-free: only `reason` and `route`, never audio bytes, filenames, transcripts, or chat text).

## Landing (One-way Doors)

| One-way door | Literal shape | Alternative rejected |
| --- | --- | --- |
| 1. Quota & concurrency admission order | Per-user lock + minute/daily quota + global semaphore run before `multer` and before `decodeAndValidatePcm16k`. | Checking quota after decoding: allows unthrottled CPU/RAM exhaustion via corrupt uploads. |
| 2. Unlink serialization | `SELECT id, password FROM users WHERE id = $1::uuid FOR UPDATE` inside `unlinkOAuthProvider` transaction. | `SERIALIZABLE` isolation globally: introduces unrelated serialization retry errors across other user mutations. |

## Acceptance Criteria (EARS)

1. **AC 1 (M4 — Quota Before Decode):** WHEN a user exceeds their per-minute or daily transcription quota or already has an in-flight transcription, THE API SHALL return `429` **before** buffering the multipart payload or invoking `decodeAndValidatePcm16k`.
2. **AC 2 (M4 — Global Concurrency & Decoder Timeout):** WHEN concurrent transcriptions reach `EXPENSE_CHAT_STT_MAX_CONCURRENT`, THE API SHALL reject additional requests with `503` without spawning another decoder; AND WHEN the audio decoder exceeds `EXPENSE_CHAT_STT_DECODE_TIMEOUT_MS`, THE API SHALL `SIGKILL` the child process and return `504`.
3. **AC 3 (M4 — Upload Size, Magic Bytes & Upstream Timeout):** WHEN an upload exceeds `MAX_AUDIO_BYTES`, THE API SHALL return `413`; WHEN MIME or container magic bytes do not match WebM/MP4, THE API SHALL return `415`; AND WHEN the upstream Whisper/Sherpa provider stalls past `EXPENSE_CHAT_STT_TIMEOUT_MS`, THE API SHALL abort the request and return `503`.
4. **AC 4 (L5 — Concurrent OAuth Unlink Anti-Lockout):** WHEN a passwordless user with two linked OAuth providers sends two concurrent `DELETE /users/me/connections/:provider` requests, THE API SHALL allow exactly one (`200`) and reject the other (`400`), leaving one linked provider.
5. **AC 5 (L6 — Universal Chat Quota & Proposal Cap):** WHEN a user submits repeated `POST /transaction-chat/messages` requests via draft-only, `queuedStep`, `deleteExpenseId`, or `message` paths beyond their minute/daily quota, OR exceeds `EXPENSE_CHAT_MAX_PENDING_PROPOSALS` active unconfirmed proposals, THE API SHALL return `429`.
6. **AC 6 (L7 — Grounded Update Amounts):** WHEN the model returns an `update_transaction` `amountCents` or `targetAmountCents` not stated in the user's message, THE API SHALL discard the ungrounded amount rather than proposing or applying it.
