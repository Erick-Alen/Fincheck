# Fincheck chat dictation checks

Profile: light
Plan: `.specs/features/chat-dictation/plan.md`

The selectors below name tests to add during implementation. The commands use the repository's existing Vitest runners. A check passes only after its named proof runs.

## Checks

### S1 - Dictate and review

**C1** - Assert an accessible Start dictation control in new requests, clarifications and expense corrections, with and without typed text. (AC 1)
Proof: `npm --prefix frontend test -- Dashboard.test.tsx -t "shows the microphone in every idle composer"`

**C2** - After the click and permission grant, assert recording state with Stop and Cancel controls. (AC 2)
Proof: `npm --prefix frontend test -- Dashboard.test.tsx -t "enters recording after permission"`

**C3** - Press Stop and advance the clock to 30 seconds in separate cases. Assert one upload and stopped microphone tracks in each case. (AC 3)
Proof: `npm --prefix frontend test -- Dashboard.test.tsx -t "stops and uploads one clip"`

**C4** - Assert an empty field receives the transcript, existing text gets one separator and exactly 1,000 characters fit. (AC 4)
Proof: `npm --prefix frontend test -- Dashboard.test.tsx -t "appends a transcript to the draft"`

**C5** - Assert no messages request after transcription. Edit the text and verify the existing submit button and keyboard path send the edited value. (AC 5)
Proof: `npm --prefix frontend test -- Dashboard.test.tsx -t "sends only after the user submits"`

**C6** - Through the real chat API with controlled model outputs, witness no financial write until the normal confirmation and exactly one write afterward. (AC 6)
Proof: `npm --prefix api run test:e2e -- -t "requires confirmation for a dictated expense"`

**C7** - Cancel, close and sign out during recording and during transcription. Assert released tracks and no late transcript applied after reopening. (AC 7)
Proof: `npm --prefix frontend test -- Dashboard.test.tsx -t "drops an abandoned recording or response"`

**C8** - Check denied permission, unavailable format, microphone error, upload error and 1,001 combined characters. Verify an editable field with the prior text and a reason. (AC 8)
Proof: `npm --prefix frontend test -- Dashboard.test.tsx -t "preserves text on dictation failure"`

**C9** - Hold the transcription pending and verify Transcribing… and no second start. (AC 9)
Proof: `npm --prefix frontend test -- Dashboard.test.tsx -t "prevents overlapping dictation"`

### S2 - Audio handling and provider configuration

**C10** - POST valid WebM and MP4 speech clips. Assert HTTP 200 and a nonempty text field of at most 1,000 characters. (AC 10)
Proof: `npm --prefix api test -- chat-transcription.spec.ts -t "returns bounded text for supported audio"`

**C11** - POST missing, corrupt, silent and over-30-second inputs and assert HTTP 400. Verify that a valid clip at the duration boundary is accepted. (AC 11)
Proof: `npm --prefix api test -- chat-transcription.spec.ts -t "rejects invalid or empty speech"`

**C12** - POST without a token and with an invalid token. Assert 401 and zero calls to the transcriber. (AC 12)
Proof: `npm --prefix api test -- chat-transcription.spec.ts -t "authenticates before transcription"`

**C13** - POST five MiB plus one byte. Assert 413 and zero transcriber calls. (AC 13)
Proof: `npm --prefix api test -- chat-transcription.spec.ts -t "rejects oversized uploads"`

**C14** - POST an unsupported format and a file declared as supported with mismatched media. Assert 415 and zero transcriber calls. (AC 14)
Proof: `npm --prefix api test -- chat-transcription.spec.ts -t "rejects unsupported media"`

**C15** - Assert a second in-flight request returns 429, the seventh request in one minute returns 429, and another user is independent. (AC 15)
Proof: `npm --prefix api test -- chat-transcription.spec.ts -t "limits overlapping and repeated requests"`

**C16** - Exercise disabled, unavailable and 20-second timeout cases. Assert HTTP 503 and zero calls to any alternative provider. (AC 16)
Proof: `npm --prefix api test -- chat-transcription.spec.ts -t "reports provider failures without fallback"`

**C17** - After success, provider failure and cancellation, assert resources are released and no audio or transcript content reaches storage or logs. (AC 17)
Proof: `npm --prefix api test -- chat-transcription.spec.ts -t "releases audio without retaining content"`

**C18** - Assert logs record outcome and elapsed time while omitting audio and transcript content. (AC 18)
Proof: `npm --prefix api test -- chat-transcription.spec.ts -t "reports only operational metadata"`

**C19** - Start the Nest application twice with distinct supported adapter configurations. Assert that each selected adapter handles the HTTP request and both expose the same contract. (AC 19)
Proof: `npm --prefix api test -- chat-transcription.spec.ts -t "switches transcribers through startup configuration"`

**C20** - Assert exact centavo parsing for explicit reais-and-centavos, standalone centavos without 100x whole-reais inflation, bounded Portuguese number words, and informal reais-and-cents phrases, while keeping non-monetary inputs empty. (AC 20)
Proof: `npm --prefix api test -- expense-amount.spec.ts -t "recognizes spoken and transcribed Portuguese BRL amounts"`

## Coverage

| Set (size) | Member -> proof | Unproven |
| --- | --- | --- |
| POST /transaction-chat/transcriptions (7) | 200 C10 · 400 C11 · 401 C12 · 413 C13 · 415 C14 · 429 C15 · 503 C16 | - |
| Landing doors (2) | audio boundary C10 · replaceable transcriber C19 | - |
| Supported input formats (2) | WebM C10 · MP4 C10 | - |
| Recording exit (3) | cancel C7 · close C7 · sign-out C7 | - |
| Composer context (3) | new request C1 · clarification C1 · correction C1 | - |
| Spoken BRL forms (4) | reais-and-centavos C20 · standalone centavos C20 · number words C20 · informal reais-and-cents C20 | - |

## Swept

- Validation: C4, C10, C11, C13, C14, C20
- Failure modes: C7, C8, C11, C16, C17
- Idempotency: C3, C7 and existing proposal confirmation in C6. Retrying audio has no financial effect.
- Authorization: C12, C15
- Concurrency: C7, C9, C15
- Data lifecycle: C7, C17
- Dependency failure: C8, C16
- State transitions: C1–C9
- Observability: C17, C18

## Handoff

- Existing files sampled total 98,815 bytes (roughly 25k tokens at four bytes per token). Reserve another 60,000 bytes for new tests and the implementation (roughly 15k tokens). Combined budget estimate is roughly 40k of the default 150k.
- Mechanism: one builder (approved). Build implements both local `SpeechTranscriber` adapters (`whisper-cpp` HTTP and `sherpa-onnx` WebSocket) alongside bounded spoken-BRL grounding so the human-voice pilot can run directly through Fincheck. Default verification uses the light profile. Run API integration tests with the disposable database described in the README.
