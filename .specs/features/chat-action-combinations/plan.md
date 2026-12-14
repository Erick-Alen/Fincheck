# Chat action combinations

## Problem

When a signed-in user describes a multi-step financial workflow in one message — such as creating a new account with an explicit type, color, and opening balance and recording an expense or income on that account — `parseExpenseIntent` converts `scope: "multiple"` into `unsupported` and rejects the entire request. Users must manually break connected operations into separate chat prompts and retype shared context such as the account name.

When this ships, a user can state up to 5 supported chat actions in a single typed or dictated message; Fincheck decomposes them into an ordered step-by-step queue, grounds every field of every step without silent inference, asks clarifications when any step omits a required detail, and requires explicit confirmation for each write in sequence before advancing to the next step.

## Flow

Reuses `ExpenseChat` (exists), `TransactionChatController` (exists), `TransactionChatService` (exists), `ChatActionsService` (exists), `ExpenseChatProposal` (exists), and the deterministic grounding helpers in `expense-amount.ts` (exists) and `account-intent.ts` (exists).

```mermaid
flowchart TD
    MSG["User sends combined message or next queued step"] --> CTRL["TransactionChatController (exists)"]
    CTRL --> SVC["TransactionChatService (exists)"]
    SVC --> EXT["ModelChatPlan schema (door 1)"]
    EXT --> GRD["Per-step deterministic grounding in TransactionChatService (exists)"]
    GRD --> PREP["ChatActionsService (exists) / proposal builder"]
    PREP --> PROP["ExpenseChatProposal (exists)"]
    PROP --> UI["ExpenseChat queue driver (door 2)"]
    UI -->|Confirm current step| CONF["POST /transaction-chat/proposals/:proposalId/confirm (exists)"]
    CONF -->|Advance remainingSteps| CTRL
```

## Impact

| Front | What changes |
| --- | --- |
| Intent contract | `scope: "multiple"` no longer collapses to `unsupported` when 2–5 supported actions are extracted; `ModelChatPlan` returns an ordered `steps` list of 1–5 grounded action intents while rejecting batches over 5 steps or batches containing unsupported/foreign-currency/auth-jump actions. |
| Cross-step grounding | An anaphoric account reference in a later step (such as *"dali"*, *"nela"*, *"nessa conta"*, *"from it"*, *"there"*) may resolve `accountName` only to an account explicitly named in an earlier step of the same user message, never to an unmentioned account. |
| Chat API & UI queue | `POST /transaction-chat/messages` prepares one active step at a time and returns `stepProgress` (`{ current, total }`) plus `remainingSteps` when queued steps follow, and accepts a `queuedStep` resumption payload after the user confirms the current step so the next step resolves against freshly committed PostgreSQL state (including an account just created in step 1). |
| Stored data | None — each write step creates and confirms its own `ExpenseChatProposal` row as it becomes active. Existing rows require no migration or backfill. |

## Relations

None - no stored-data shape change. Each queued write step persists its own `ExpenseChatProposal` row when that step reaches preview, reusing the existing single-proposal lock and idempotent receipt lifecycle.

## Surface

| Route | In | Out | Status |
| --- | --- | --- | --- |
| `POST /transaction-chat/messages` | Either a new `message` (1–5 actions) with `timeZone`, a clarification/correction for the active step alongside `remainingSteps` and `stepProgress`, or the next `queuedStep` with `remainingSteps`, `stepProgress`, and `timeZone` | Existing single-step reply (`clarification`, `proposal`, `action_proposal`, `action_options`, `expense_selection`, `result`, `ui_action`, `notice`, or `unsupported`) augmented with optional `stepProgress` (`{ current, total }`) and `remainingSteps` | `200` step prepared or rejected with notice/unsupported, `400` invalid payload or >5 queued steps, `401` unauthenticated, `429` rate limited, `503` model unavailable |

## Landing

| One-way door | Literal shape | Alternative rejected |
| --- | --- | --- |
| 1. Multi-step intent envelope | `ExpenseIntentExtractor` returns a `ModelChatPlan` normalized to 1–5 ordered `ModelExpenseIntent` steps (accepting both existing single-intent JSON and `{ scope: "multiple", steps: [...] }`, each step carrying its `clause` excerpt for per-step amount/color/type grounding). Requests with >5 steps return a `notice`, and requests where any step is `unsupported` or an auth jump (`sign_out`, `sign_in`, `register`) reject the batch before step 1 prepares. | Turning `scope: "multiple"` directly into unvalidated tool calls bypasses per-step zero-inference grounding; allowing unbounded step arrays risks small-model output truncation and runaway multi-write queues. |
| 2. Sequential client-driven step queue | Each response from `POST /transaction-chat/messages` resolves only the active step against live PostgreSQL data and echoes `stepProgress` and validated `remainingSteps`. After `POST /transaction-chat/proposals/:proposalId/confirm` commits step $k$ (or a read-only step $k$ completes), `ExpenseChat` immediately posts step $k+1$ as `queuedStep` without re-invoking the LLM. | Pre-creating proposals for all steps up front fails whenever step $k+1$ depends on an entity created in step $k$ (such as a new `BankAccount` whose UUID does not exist until step 1 is confirmed); re-calling the LLM between steps wastes quota, adds 10–15 s CPU latency per step, and risks drift. |

- Nothing else in this change is hard to reverse.

## Criteria

### S1: Execute a multi-action request step by step with cross-step context (P1)

A user states two or more connected actions in one message (for example, creating an account and recording a transaction on it) and confirms each step in order.

**Acceptance Criteria**

1. WHEN a chat message states 2 to 5 supported actions THEN `POST /transaction-chat/messages` SHALL invoke the intent extractor once, prepare step 1 with `stepProgress: { current: 1, total: N }`, and return the remaining `N - 1` validated steps in `remainingSteps`.
2. WHEN a later step in a combined message refers to an account created or named in an earlier step of the same message (by name or anaphora such as *"dali"*, *"nela"*, *"nessa conta"*, *"from it"*, or *"there"*) THEN the API SHALL preserve that `accountName` in the queued step and resolve it against PostgreSQL once the earlier step has been confirmed.
3. WHILE `stepProgress` has `total > 1`, `ExpenseChat` SHALL display a visible step indicator (`Step <current> of <total>`) alongside the active prompt, selection, or confirmation card.
4. WHEN the user confirms the active write proposal in a multi-step queue THEN `ExpenseChat` SHALL commit only that step via `POST /transaction-chat/proposals/:proposalId/confirm`, record its outcome in the chat log, refresh dashboard queries, and automatically request preparation of the next `queuedStep` without calling the LLM again.
5. WHEN a step in a multi-step queue is a read-only query (`list_transactions`, `get_balance`, `list_accounts`, `list_categories`) or non-auth UI toggle (`show_amounts`, `hide_amounts`, `open_filters`) THEN `ExpenseChat` SHALL render that step's result and automatically advance to the next `queuedStep`.

**Independent test:** Send *"Crie uma conta chamada PicPay do tipo dinheiro na cor verde com saldo inicial de 16 mil reais e tire 45,90 reais dali para o almoço do dia 18 de novembro, categoria Alimentação"*, confirm step 1 (`CREATE_ACCOUNT` for PicPay), observe step 2 (`CREATE_EXPENSE` on the newly created PicPay account) appear automatically as `Step 2 of 2`, confirm step 2, and verify both the PicPay account and the R$ 45,90 expense exist in PostgreSQL.

### S2: Preserve zero-inference grounding, clarifications, cancellation, and bounds across queued steps (P1)

Every step in a combined request obeys the same zero-inference rules as a standalone request, and canceling or hitting a guardrail stops remaining unconfirmed steps cleanly.

**Acceptance Criteria**

6. The API SHALL ground each step's amounts, opening balance, account type, color, and account name against that step's stated clause (plus explicit cross-step account references within the same message) without inventing omitted fields or leaking an amount from step 1 into step 2.
7. IF the active step omits a required field (such as `accountType`, `color`, or `openingCents` on `create_account`, or `name`, `amountCents`, `dateText`, `accountName`, or `categoryName` on `create_expense`/`create_income`) THEN the API SHALL ask for or prompt that missing detail for the active step while retaining `remainingSteps` and `stepProgress` until the active step completes or is canceled.
8. WHEN the user activates **Cancel** or sends a bare cancel phrase (`cancel`, `cancelar`, `desistir`, `esquecer`, `deixa pra lá`, `não quero mais`) during step $k$ of a multi-step queue THEN `ExpenseChat` SHALL keep steps $1 \dots k-1$ that were already confirmed, discard step $k$ and all `remainingSteps`, and display a cancellation notice in the chat log.
9. IF a single message requests more than 5 actions THEN `POST /transaction-chat/messages` SHALL return `200` with a `notice` stating the 5-action maximum and create zero proposals.
10. IF any step in a combined message is `unsupported` (including foreign currencies such as USD or EUR) or requests an authentication transition (`sign_out`, `sign_in`, `register`) mixed with other actions THEN `POST /transaction-chat/messages` SHALL reject the combined message without preparing partial proposals.
11. IF confirmation of step $k$ fails (such as `409` stale target or expired proposal) THEN `ExpenseChat` SHALL halt automatic advancement, preserve prior confirmed steps, discard `remainingSteps`, and show the error so the user can inspect state before continuing.
12. WHEN `ExpenseChat` sends a `queuedStep` resumption request to `POST /transaction-chat/messages` THEN the API SHALL prepare that step without consuming a second per-minute LLM message quota slot or invoking `ExpenseIntentExtractor`.

**Independent test:** Send a 2-step message where step 1 omits `accountType` (*"Crie uma conta chamada Mercado Pago na cor amarela com saldo inicial de 500 reais e lance uma despesa de 30 reais de café hoje nela"*), pick `Cash` on step 1, confirm step 1, then click **Cancel** on step 2 and verify only the `Mercado Pago` account was created and zero transactions were written.

## Out of scope

| Excluded | Why |
| --- | --- |
| All-or-nothing multi-step rollback after earlier steps were confirmed | The user chose sequential step-by-step confirmation where each step commits to PostgreSQL upon individual confirmation. |
| Conditional or looping workflows (*"if my balance is above X, transfer Y"*) | Requires a rule/workflow engine beyond bounded decomposition of explicit user commands. |
| Scheduled or recurring future actions | Fincheck chat executes immediate operations on current records. |
| More than 5 actions in a single message | Keeps local 4B LLM structured output bounded within token limits and reviewable on mobile screens. |

## Assumptions

| Assumption | Chosen default | Rationale | Confirmed? |
| --- | --- | --- | --- |
| Execution and confirmation model | Sequential step-by-step queue: confirm and commit one action at a time in order | User selected step-by-step queue over single atomic batch; also lets step $k+1$ query real PostgreSQL entities committed by step $k$ (e.g. a newly created account). | y |
| Maximum actions per message | 5 actions per message, raising local LLM output budget (`num_predict` / `max_tokens`) to `1024` | Five compact intent steps (~450–600 tokens) fit comfortably inside `1024` tokens on `Qwen3.5-4B` (`ctx-size 4096`) without truncation. | n |
| Missing `create_account` details inside a queue (or standalone) | Prompt for missing `create_account` fields (`name`, `openingCents`, `color`, `accountType`) without dropping `remainingSteps` | Prevents a missing color or opening balance on step 1 from wiping step 2 of a dictated multi-step request. | y |

**Open questions:** none - all resolved or logged above.

## Observable

| Surface | Decision | Landing |
| --- | --- | --- |
| `ExpenseChat` dialog | Step progress indicator, sequential confirmation log, and loading between steps | AC 3–5. Retains each confirmed step summary in the chat history before showing the next step. |
| `ExpenseChat` dialog | Clarification and option selection mid-queue | AC 7. Active step resolves missing details while `remainingSteps` stay queued. |
| `ExpenseChat` dialog | Cancellation and mid-queue failure states | AC 8 and AC 11. Already-confirmed steps stay committed; pending queue is cleared with an explicit notice/error. |
| `ExpenseChat` dialog | Empty and unauthorized states | Existing - unchanged from `expense-chat` and `chat-dictation`. |
| API `POST /transaction-chat/messages` | Extended request/response fields (`queuedStep`, `remainingSteps`, `stepProgress`), bounds, and quota | AC 1–2, AC 6–7, AC 9–10, and AC 12. Existing single-action requests keep identical behavior. |
| API `POST /transaction-chat/messages` | Versioning | n/a - consumed solely by the Fincheck frontend shipped in the same repository. |

## Sources

- [Existing chat intent schema and prompt](../../../api/src/modules/transaction-chat/expense-intent.ts) — defines `ModelExpenseIntent` and current `scope: "multiple"` handling.
- [Existing chat service and proposal confirmation](../../../api/src/modules/transaction-chat/transaction-chat.service.ts) — defines single-step preparation, quota enforcement, and idempotent `FOR UPDATE` confirmation.
- [Fincheck AI capabilities architecture](../../ai-capabilities.md) — defines conversational action boundaries and deterministic grounding rules.
