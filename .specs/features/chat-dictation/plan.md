# Fincheck chat dictation

Approved for build with bounded Portuguese spoken-amount grounding and local Whisper/Sherpa adapters. Verification profile is `light`.

## Problem

Users type every Fincheck chat request and clarification. On a phone, entering amounts, account names, and dates adds friction to a flow that already requires review before a financial change. The 41 browser journeys validate the text workflow. They provide no measurements of typing time or transcription quality.

The first release lets a signed-in user dictate a Brazilian Portuguese message, edit the transcript in the existing composer, and send it through the normal chat flow.

## Flow

1. `ExpenseChat` (exists) starts recording after a user action and permission. The composer retains its text.
2. The new transcription endpoint (door 1) accepts one clip when the user stops. The API invokes a configured self-hosted transcriber and returns text or an error within a bounded wait.
3. `ExpenseChat` (exists) adds the transcript to the composer for review. A canceled, failed, or obsolete request leaves the typed text intact.
4. On **Send**, `TransactionChatController` (exists) interprets the edited text and `statedAmountCents` (exists) grounds numeric and bounded spoken Portuguese BRL expressions. A separate confirmation still applies to any proposed financial write.

## Impact

| Front | What changes |
| --- | --- |
| Chat composer | Add a microphone beside the existing input. Use it for new requests, clarification replies, and pending expense corrections where the composer is already present. |
| Chat API | Add an authenticated audio-to-text route. The transcriber and the financial intent model have separate configuration. |
| Financial state | Dictation does not create a proposal or change a financial record. The existing message and confirmation endpoints keep their interfaces. |
| Stored data | Audio is transient. No migration, saved recordings, or new chat history. |

## Relations

None - no stored-data shape change.

## Surface

| Route | In | Out | Status |
| --- | --- | --- | --- |
| `POST /transaction-chat/transcriptions` | Authenticated multipart request with one `audio` file in WebM or MP4 | `{ "text": "…" }` or the existing JSON error envelope | `200` transcript, `400` missing or invalid audio, invalid duration, or no speech, `401` unauthorized, `413` exceeds size limit, `415` unsupported media, `429` rate or concurrency limit, `503` disabled, unavailable, or timed out |

## Landing

| One-way door | Literal shape | Alternative rejected |
| --- | --- | --- |
| 1. Audio boundary | `POST /transaction-chat/transcriptions` accepts one bounded clip and returns editable text. The initial trust boundary is the Fincheck API and its configured self-hosted transcription service. No automatic hosted fallback. | Browser recognition delegates provider behavior to the browser and offers less control over processing location. A third-party hosted service adds a data-sharing decision outside this draft. |
| 2. Replaceable transcriber | The NestJS API injects a `SpeechTranscriber` with one `transcribe` operation. It accepts validated audio with a language hint and cancellation signal, and returns text. Configuration selects provider, endpoint and model at startup. A runtime that loads one model also needs its own model configuration changed. | A route tied to a named model couples financial chat releases to transcription upgrades. Dynamic routing adds a separate operational concern to this local feature. |

## Criteria

### S1: Dictate and review a message (P1)

**Acceptance Criteria**

1. WHILE a supported composer is idle, the dashboard SHALL show an accessible **Start dictation** control beside the input, including when it already contains text.
2. WHEN the user activates **Start dictation** and grants permission THEN the composer SHALL show recording state with **Stop** and **Cancel** controls.
3. WHEN the user stops or reaches the 30-second recording limit THEN the browser SHALL release the microphone and submit one clip for transcription.
4. WHEN transcription succeeds and the combined text fits the 1,000-character composer THEN the composer SHALL append the transcript to the existing text separated by one space when needed.
5. The dashboard SHALL send a chat message only when the user activates **Send** or its existing keyboard equivalent.
6. The chat SHALL require its existing explicit confirmation before applying a financial proposal based on dictated text.
7. WHEN the user cancels, closes the dialog, or signs out during dictation THEN the browser SHALL release the microphone and ignore a late result from that attempt.
8. IF microphone permission is denied, no supported recording format is available, an upload fails, or the result exceeds the remaining composer capacity THEN the dashboard SHALL preserve the existing text and present a text-entry path with the reason.
9. WHILE a clip is being transcribed, the composer SHALL show **Transcribing…** and prevent a second recording from starting.

**Independent test:** Dictate a request over existing text, edit it and send it. Inspect the proposal and confirm it. Repeat with denied permission and with a late response after closing the dialog.

### S2: Bound audio handling and failures (P1)

**Acceptance Criteria**

10. WHEN an authenticated request supplies valid supported audio with speech THEN the API SHALL return `200` with nonempty `text` no longer than 1,000 characters.
11. IF audio is missing, unreadable, silent, or longer than 30 seconds THEN the API SHALL return `400`.
12. IF there is no valid session THEN the API SHALL return `401` before invoking the transcriber.
13. IF the uploaded audio exceeds 5 MiB THEN the API SHALL return `413` before invoking the transcriber.
14. IF the media format is unsupported THEN the API SHALL return `415` before invoking the transcriber.
15. IF a user already has one transcription in flight or exceeds six accepted attempts per minute THEN the API SHALL return `429` without starting another transcription.
16. IF dictation is disabled, the transcriber is unavailable, or processing exceeds 20 seconds THEN the API SHALL return `503` without calling another provider.
17. WHEN a request completes or fails THEN Fincheck SHALL release temporary audio resources without storing the clip or logging audio or transcript content.
18. WHEN the API completes an attempt THEN it SHALL record only operational metadata needed for diagnosis, including outcome and elapsed time.
19. WHEN the API starts with a different supported transcriber configuration THEN the same route SHALL use the selected adapter while keeping its public request and response shapes.
20. WHEN a chat message states a Brazilian Portuguese amount using explicit reais and centavos, standalone centavos, bounded Portuguese number words, or informal reais-and-cents phrasing THEN Fincheck SHALL recognize the exact amount in centavos without truncating cents or scaling standalone centavos as whole reais.

**Independent test:** Exercise the route with recorded fixtures and a controlled transcriber. Verify response statuses, provider calls, and audio cleanup. Then run the same representative clips with the real transcriber.

## Out of scope

| Excluded | Why |
| --- | --- |
| Streaming transcripts, continuous listening, and voice replies | The first release transcribes one short clip after recording stops. |
| Uploaded voice notes, historical recordings, and offline browser operation | Audio is a temporary input for the current composer. |
| English dictation, third-party hosted processing, open-ended currency slang normalization, and multi-action plans | Each changes evaluation or product scope. Existing English text requests still use the current chat. |

## Assumptions

| Assumption | Chosen default | Rationale | Confirmed? |
| --- | --- | --- | --- |
| Processing location | A transcriber under the same operator's control, reached by the API | Keeps raw audio in the operator's environment and permits a replaceable engine. | y |
| Browser release targets | Chrome on desktop and Android, Safari on iPhone | Desktop helps with repeatable browser tests. Physical phone coverage matters for microphone permission and media container differences. | n |
| Limits in criteria 3 and 11–16 | 30 s, 5 MiB, one in flight per user, six attempts per minute, 20 s processing timeout | The browser shows a countdown and stops at 30 s. The API checks actual audio duration independently and enforces the byte limit separately. At 64 kb/s, 30 s is about 0.23 MiB before container overhead. Keep the provisional 5 MiB cap until mobile recordings establish headroom. | y |
| Browser transport | HTTPS for a deployed app and a secure local origin for development | Microphone access requires a secure context. Test the recording MIME type at runtime. | n |
| Engine selection | Implement local `whisper-cpp` and `sherpa-onnx` adapters behind `SpeechTranscriber` and use human recordings through Fincheck to pick the default engine | Synthetic probing showed 0.18 s warm median for Orukeet ONNX versus 8.52 s for CPU Whisper Medium, while Orukeet needs real human speech to evaluate Portuguese lock. Shipping both adapters behind DI also exercises AC 19 directly. | y |

**Open questions:** none for the proposed behavior beyond the defaults awaiting review. Device evidence and candidate performance block go-live if the pilot cannot establish them.

### Effort and approval

Estimate for one developer in the existing React/NestJS app is **3–5 working days** through independent verification. The estimate assumes an available self-hosted candidate, one upload route, no schema migration, test access to the target browsers, and existing chat confirmation logic. It is an estimate, not a time measurement or commitment.

| Work | Estimate |
| --- | --- |
| Review the plan and derive checks with concrete proofs | 0.5 day |
| Compare a candidate on the target hardware and verify mobile audio capture | 0.5–1 day |
| Implement the composer flow, API, and runtime adapter | 1–1.5 days |
| Run regression tests, mobile journeys, and evaluation with real recordings | 0.75–1.25 days |
| Independent verification and documentation | 0.25–0.75 day |

The pilot uses 24 short fictitious pt-BR clips, including amounts in words, account names, dates, corrections, and background noise. Record whether the user would have to edit each transcript, measure from stop to usable text, and run with the text model also loaded. Proposed pilot threshold is at least 20 of 24 usable without edits to the intended amount, account, date, or purpose, and a warm median of at most 5 seconds on the target setup. Preserve case-level results and report cold starts separately. These are provisional product targets based on a small fixture set, not observed metrics. If the pilot shows repeated errors in spoken numbers, decide whether to include a bounded normalization change and revise the estimate before building the full feature.

There are four phases. **Plan** combines specification and essential design in this review. **Checks** translates approved criteria into observable assertions and named proofs. **Build** implements and runs those proofs. **Verify** uses an independent reviewer after the feature commit and records the verdict in `verification.md`. The plan review approves behavior, scope, data handling, and the proposed bounds. The checks carry the proof and coverage policy. A second implementation-plan document adds no decision for this scope. Deployment or third-party audio processing requires its own authorization.

For a future deployment, operate model runtimes separately from the API. Pin each runtime and model version, test the candidate on the same audio fixtures, stage a rollout, and keep the previous configuration available for rollback. A gateway can later sit behind the `SpeechTranscriber` adapter. Route transcription by language, latency, availability, and audio handling policy. Route financial intent extraction separately, where request complexity can justify a different text model. Gate either change on measured results and keep write confirmation in Fincheck.

## Observable

| Surface | Decision | Landing |
| --- | --- | --- |
| Composer | Empty, control ordering, keyboard access | AC 1–2 and 5. Microphone beside text input. |
| Composer | Recording and loading | AC 2–3 and 9. |
| Composer | Cancel, close, error and unsupported device | AC 7–8. |
| Composer | Unauthorized | Existing - dashboard requires a signed-in session. AC 12 covers the API. |
| Composer | Destructive action confirms | AC 6. Existing proposal confirmation. |
| Transcription route | Success, error shape, authorization and rate limit | AC 10–16. The existing JSON error envelope applies. |
| Transcription route | Versioning | n/a - this route is consumed by the Fincheck frontend shipped with the API. |
| Transcription route | Audio lifetime, concurrency, retries, and observability | AC 7 and 15–18. Each retry is a new user action with no financial effect. |
| Transcription route | Provider configuration | AC 19 and door 2. |
| Chat message grounding | Spoken and transcribed pt-BR BRL amounts | AC 20. Bounded extension in `statedAmountCents`. |
| README | Setup, supported browsers, and evidence | Existing - augment the chat setup and validation section in English. |

## Sources

- [Current Fincheck chat behavior and validation](../../../README.md#fincheck-chat).
- [Existing chat composer](../../../frontend/src/view/pages/Dashboard/components/ExpenseChat/index.tsx) and [chat controller](../../../api/src/modules/transaction-chat/transaction-chat.controller.ts).
- [MDN microphone access and permissions](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia) and [recording format support](https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder/isTypeSupported_static).
- [Whisper server API](https://github.com/ggml-org/whisper.cpp/blob/master/examples/server/README.md) and [Orukeet integration with OpenWhispr](https://github.com/Oruk-AI/orukeet/blob/main/integrations/openwhispr/README.md).
