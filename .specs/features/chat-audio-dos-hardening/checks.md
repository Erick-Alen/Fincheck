# Transcription & Chat DoS + Quota Hardening checks

Profile: light
Plan: `.specs/features/chat-audio-dos-hardening/plan.md`

`$API_TEST` below stands for:
`TEST_DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' npm --prefix api test --`

## Verification Matrix

| Check | Requirement | Proof |
| --- | --- | --- |
| **C1** | Quota & in-flight lock enforced before upload parsing / decoding (AC 1, M4) | `$API_TEST chat-dos-hardening.spec.ts` + `$API_TEST chat-transcription.spec.ts` |
| **C2** | Global concurrency semaphore (`503`) and decoder wall-clock timeout (`504` + `SIGKILL`) (AC 2, M4) | `$API_TEST chat-dos-hardening.spec.ts` |
| **C3** | Upload byte limit (`413`), MIME/magic-byte validation (`415`), and upstream Whisper `AbortSignal.timeout` (`503`) (AC 3, M4) | `$API_TEST chat-dos-hardening.spec.ts` + `$API_TEST chat-transcription.spec.ts` |
| **C4** | Concurrent OAuth unlink `FOR UPDATE` serialization prevents lockout (AC 4, L5) | `$API_TEST oauth-linking.spec.ts -t "serializes concurrent OAuth unlinks"` |
| **C5** | Universal `prepare` quota across draft-only / `queuedStep` / `deleteExpenseId` paths, oversized message rejection (`400`), and pending proposal cap (`429`) (AC 5, L6) | `$API_TEST chat-dos-hardening.spec.ts` + `$API_TEST expense-chat.spec.ts` |
| **C6** | `update_transaction` rejects model-hallucinated `amountCents` / `targetAmountCents` not present in user message (AC 6, L7) | `$API_TEST chat-dos-hardening.spec.ts` + `$API_TEST expense-chat.spec.ts` |
| **C7** | Full regression suite + builds | Full `api test`, `api build`, `frontend test`, `frontend build` |
