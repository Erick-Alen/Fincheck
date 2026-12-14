# Chat action combinations checks

Profile: light
Plan: `.specs/features/chat-action-combinations/plan.md`

13 checks in 2 slices · 2 one-way doors · 0 open, of which 0 block

## Checks

### S1 - Execute a multi-action request step by step with cross-step context · 5 files · 55 KB · ~14k

**C1** - POST a combined message with 2 to 5 supported actions to `POST /transaction-chat/messages`. Assert the intent extractor is called once, HTTP `200` prepares step 1 with `stepProgress: { current: 1, total: N }`, and `remainingSteps` holds the `N - 1` validated steps in order. (AC 1, Door 1)
Proof: `npm --prefix api test -- chat-combinations.spec.ts -t "decomposes a multi-action message into step 1 and remainingSteps"`

**C2** - POST a 2-step message creating an account (`PicPay`, `CASH`, `#40C057`, `R$ 16.000,00`) and spending `R$ 45,90` *"dali"* on `2026-11-18` (`Almoço`, `Alimentação`). Confirm step 1 via `POST /transaction-chat/proposals/:proposalId/confirm`, then POST step 2 as `queuedStep` to `POST /transaction-chat/messages` and confirm step 2. Assert `PicPay` is created after step 1 confirmation, step 2 resolves `PicPay` from PostgreSQL via the cross-step reference without calling the LLM again, and confirming step 2 records the `R$ 45,90` `OUTCOME` transaction on `PicPay`. (AC 2, AC 4, Door 2)
Proof: `npm --prefix api test -- chat-combinations.spec.ts -t "resolves a newly created account across sequential queued steps"`

**C3** - In `ExpenseChat`, submit a 2-step combined request, assert `Step 1 of 2` is visible alongside step 1's confirmation card, confirm step 1, assert step 1's completion entry stays in the conversation log while `Step 2 of 2` automatically loads and renders step 2's confirmation card without a second user message, and confirm step 2 to refresh transactions and bank accounts. (AC 3, AC 4, Door 2)
Proof: `npm --prefix frontend test -- Dashboard.test.tsx -t "advances through a multi-action queue one confirmation at a time"`

**C4** - In `ExpenseChat`, submit a multi-step request where step 1 is a read-only query (`result`) or non-auth UI toggle (`show_amounts`, `hide_amounts`, `open_filters`) followed by a queued write step. Assert step 1 renders its result or applies the toggle and automatically prepares `Step 2 of 2` without closing the dialog prematurely. (AC 5)
Proof: `npm --prefix frontend test -- Dashboard.test.tsx -t "auto-advances past read-only and non-auth toggle steps in a queue"`

### S2 - Preserve zero-inference grounding, clarifications, cancellation, and bounds across queued steps · 7 files · 45 KB · ~11k

**C5** - Exercise `parseChatPlan` and `POST /transaction-chat/messages` with multi-step messages where the model swaps or invents amounts, colors, or account types across steps, or omits an amount on step 2. Assert each step grounds amounts, opening balance, color, and account type strictly against its own stated clause (plus explicit cross-step account references in the same message), never leaking step 1's amount into step 2. (AC 6, Door 1)
Proof: `npm --prefix api test -- chat-combinations.spec.ts -t "grounds each queued step against its own clause without cross-step amount leakage"`

**C6** - POST multi-step messages where step 1 (`create_account`) omits `accountType` or `color`, and where step 2 (`create_expense`) omits `amountCents` or `categoryName`. Assert the API prompts for the active step's missing detail while preserving `remainingSteps` and `stepProgress`, and completing the clarification resumes the queue through confirmation of all steps. (AC 7)
Proof: `npm --prefix api test -- chat-combinations.spec.ts -t "preserves remainingSteps across account and transaction clarifications"`

**C7** - In `ExpenseChat`, confirm step 1 of a 2-step queue, then click **Cancel** on step 2 (and in a second case send `"cancelar"` during a mid-queue clarification). Assert step 1's confirmed write remains committed, `remainingSteps` are discarded, no step 2 confirmation occurs, and a cancellation notice appears in the chat log. (AC 8)
Proof: `npm --prefix frontend test -- Dashboard.test.tsx -t "cancels remaining queued actions while keeping earlier confirmed steps"`

**C8** - POST a combined message whose model plan contains 6 actions (`> 5`). Assert HTTP `200` with `kind: "notice"` naming the 5-action maximum and zero `ExpenseChatProposal` rows created. (AC 9)
Proof: `npm --prefix api test -- chat-combinations.spec.ts -t "rejects messages with more than five actions"`

**C9** - POST combined messages mixing a valid action with an `unsupported` step (e.g. foreign currency USD) or an auth transition (`sign_out`, `sign_in`, `register`), plus a `scope: "multiple"` fragment lacking `steps`. Assert `POST /transaction-chat/messages` rejects the whole batch with zero partial proposals created. (AC 10, Door 1)
Proof: `npm --prefix api test -- chat-combinations.spec.ts -t "rejects batches containing unsupported or auth-transition steps"`

**C10** - In `ExpenseChat`, confirm step 1 of a 2-step queue when `POST /transaction-chat/proposals/:proposalId/confirm` returns `409` (stale or expired proposal). Assert `ExpenseChat` halts automatic advancement, does not send step 2's `queuedStep`, clears `remainingSteps`, and renders the error alert. (AC 11)
Proof: `npm --prefix frontend test -- Dashboard.test.tsx -t "halts the action queue when confirming a step fails"`

**C11** - Exhaust 10 `POST /transaction-chat/messages` free-text requests in one minute for a user so the 11th free-text message returns `429`, then POST a `queuedStep` resumption request for that same user and assert HTTP `200` with zero calls to `ExpenseIntentExtractor`. (AC 12)
Proof: `npm --prefix api test -- chat-combinations.spec.ts -t "resumes queuedStep without consuming LLM quota or calling the extractor"`

**C12** - POST invalid `queuedStep` payloads (more than 5 `remainingSteps`, invalid `stepProgress`, malformed `queuedStep.kind`, or missing `Authorization` header) to `POST /transaction-chat/messages` and simulate an extractor failure on a multi-action message. Assert HTTP `400` on invalid queue payloads, `401` when unauthenticated, and `503` when the model fails. (Surface)
Proof: `npm --prefix api test -- chat-combinations.spec.ts -t "validates queuedStep boundaries, authentication, and model availability"`

**C13** - Verify `OllamaExpenseExtractor` and `GeminiExpenseExtractor` transmit the multi-step `expenseIntentSchema` (accepting `steps`) and parse a 2-step model response end to end through `POST /transaction-chat/messages`. (Door 1)
Proof: `npm --prefix api test -- chat-combinations.spec.ts -t "extracts multi-step plans across ollama and gemini adapters"`

## Coverage

| Set (size) | Member -> proof | Unproven |
| --- | --- | --- |
| `POST /transaction-chat/messages` statuses (5) | `200` C1 · `400` C12 · `401` C12 · `429` C11 · `503` C12 | - |
| Landing doors (2) | multi-step intent envelope (`ModelChatPlan`) C1, C5, C13 · sequential client-driven step queue C2, C3, C11 | - |
| Step count bounds (3) | single (`1`) C5 · supported multi (`2..5`) C1 · over cap (`>5`) C8 | - |
| Disallowed batch members (4) | `unsupported` C9 · `sign_out` C9 · `sign_in` C9 · `register` C9 | - |
| Queue step outcomes (5) | write confirmation C2, C3 · read-only `result` & non-auth `ui_action` C4 · clarification/options C6 · user cancel C7 · confirmation error (`409`) C10 | - |

## Swept

- validation: C5, C8, C9, C12 (1–5 step bound, DTO validation on `queuedStep`/`remainingSteps`/`stepProgress`, per-clause deterministic grounding)
- failure modes: C9, C10, C12 (whole-batch rejection on unsupported step, queue halt on `409` confirmation failure, `503` on model failure)
- idempotency: existing - each write step creates its own `ExpenseChatProposal` row locked with `FOR UPDATE` and 24-hour receipt replay in `TransactionChatService.confirm`, plus `C11` ensures `queuedStep` resumption does not re-invoke the LLM
- authorization: C11, C12 (JWT guard `401` on `/transaction-chat/messages`, per-user database scoping on every step, per-minute LLM message quota `429`)
- concurrency: existing - `ExpenseChat` disables submit/confirm controls while `pending` is set and `TransactionChatService.confirm` serializes proposal commits with `SELECT ... FOR UPDATE`
- data lifecycle: existing - `TransactionChatService.removeExpired` prunes expired proposals and receipts every minute; queued unconfirmed steps live transiently in client memory and create proposals only when active
- dependency failure: C12, C13 (`503` when `OllamaExpenseExtractor` or `GeminiExpenseExtractor` fails or times out, with zero partial proposals saved)
- state transitions: C2, C3, C4, C6, C7, C10 (`step 1 -> clarify/options -> confirm -> step 2 -> confirm` and early exit via `Cancel` or `409`)
- observability: existing - `TransactionChatService` logs operational errors without logging financial transcript payloads

## Handoff

- Existing files touched total `81,637` bytes (~20.4k tokens at 4 bytes/token). Reserve ~48,000 bytes (~12k tokens) for `chat-combinations.spec.ts`, new `Dashboard.test.tsx` queue cases, `ModelChatPlan` grounding, and `ExpenseChat` queue state. Combined estimate is ~33k tokens, well under the 150k budget — one builder, no ask.
