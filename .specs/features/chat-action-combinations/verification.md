# Chat action combinations verification

**Verdict**: PASS
**Profile**: light
**Diff range**: 5bdc4f3..a1dae4b
**Round**: 8 - full
**Verifier**: independent sub-agent (author != verifier)

All 13 checks have passing proofs at a1dae4b. The new sole-account regression verifies that an omitted account prompts for explicit selection and that the selected account resumes the queue.

## Checks

API line references resolve under `api/src/modules/transaction-chat/chat-combinations.spec.ts`. Dashboard references resolve under `frontend/src/view/pages/Dashboard/Dashboard.test.tsx`. All named proof commands were batched by target and executed with the verbose reporter.

| Check | Claim | Proof run | Evidence | Result |
| --- | --- | --- | --- | --- |
| C1 | Prepare the first of 2–5 ordered actions with one extraction | API, decomposes a multi-action message into step 1 and remainingSteps (all four counts) | `chat-combinations.spec.ts:185` expects `200`. `:187` asserts `expect(extract).toHaveBeenCalledTimes(1)`. `:188` matches a proposal with `stepProgress: { current: 1, total }`. `:199` asserts `expect(res.body.remainingSteps.map(step => step.kind)).toEqual(steps.slice(1).map(step => step.kind))`. | PASS |
| C2 | Confirm PicPay then prepare and confirm the dependent expense | API, resolves a newly created account across sequential queued steps | `chat-combinations.spec.ts:252` checks there is no account before confirmation. `:256` matches `{ name: 'PicPay', type: 'CASH', color: '#40C057', initialBalance: 16000 }`. `:270` asserts one total extraction. `:271` matches the R$45.90 preview with date `2026-11-18` and the new account ID. `:288` matches the stored `OUTCOME` with `value: 45.9` and `bankAccountId: createdAccount.id`. | PASS |
| C3 | Show progress, preserve prior completion, advance and refresh | Dashboard, advances through a multi-action queue one confirmation at a time | `Dashboard.test.tsx:1130`, `:1137` and `:1138` assert visible `Step 1 of 2`, `Account created.` and `Step 2 of 2`. `:1149` asserts `expect(step2Request.message).toBeUndefined()`. `:1159` expects both `/bank-accounts` and `/transactions` after step 2. | PASS |
| C4 | Advance after read and UI-only actions in the open chat | Dashboard, auto-advances past read-only and non-auth toggle steps in a queue | `Dashboard.test.tsx:1238`–`:1241` assert the balance, second-step confirmation and open chat. `:1206` and `:1251` prove amounts hidden and filters visible. `:1255`–`:1260` assert the dialog stays visible, all three action messages render, progress reaches `Step 4 of 4`, and the visibility flag returns to true. | PASS |
| C5 | Ground each step's amounts, type, color, and account independently | API, grounds each queued step against its own clause without cross-step amount leakage (all variants), plus unnamed second-expense regressions | `chat-combinations.spec.ts:330` prompts for the invented type. `:335` matches source values for Mercado Pago, R$6,505.46 and yellow `#FAB005`. `:343` and `:344` assert an absent queued amount and an explicit prior account reference. `:369` and `:370` assert unsupported and zero proposals on disputed partitions. `:57`–`:67` cover the previous unnamed-step amount leak, including the account-led clause, and assert `{ kind: 'unsupported' }` for the disputed partition. | PASS |
| C6 | Retain progress and the queue while clarifying required transaction and account details | API, preserves remainingSteps across account and transaction clarifications, plus copied-date/category regressions | `chat-combinations.spec.ts:481` and `:501` match the required color and type prompts with step 1 of 2. `:491` and `:507` assert the queue retains one step. `:517` and `:539` match amount and category prompts with step 2 of 2. `:565`–`:568` check both persisted writes. `chat-combinations.spec.ts:440` matches `field: 'accountName'` and the sole account by ID with queue progress, and `:452` matches the resumed proposal after explicit selection. | PASS |
| C7 | Cancel by button or text and preserve confirmed writes | Dashboard, cancels remaining queued actions while keeping earlier confirmed steps | `Dashboard.test.tsx:1343`–`:1349` assert cancellation, cleared progress, the created account retained, zero transactions and no expense confirm call. `:1364`–`:1373` assert the second cancellation notice, cleared progress, and a fresh subsequent request containing only message and time zone. | PASS |
| C8 | Reject six actions with a five-action notice and zero proposals | API, rejects messages with more than five actions | `chat-combinations.spec.ts:585` expects `200`. `:587`–`:589` match `notice`, `/at most 5 actions/`, and zero proposal rows. | PASS |
| C9 | Reject unsupported, auth and malformed combined replies before proposals | API, rejects batches containing unsupported or auth-transition steps | `chat-combinations.spec.ts:623`–`:624`, `:647`–`:648` and `:660`–`:661` each expect `unsupported` and zero proposals. | PASS |
| C10 | Show confirmation failure and halt the queue | Dashboard, halts the action queue when confirming a step fails | `Dashboard.test.tsx:1378` supplies a 409. `:1397`–`:1399` assert the expiry alert, absent step indicator and only two requests. | PASS |
| C11 | Resume after reaching quota without re-extraction | API, resumes queuedStep without consuming LLM quota or calling the extractor | `chat-combinations.spec.ts:671` and `:673` expect ten `200`s then a `429`. `:688` expects `200` and `:690` asserts `expect(extract).not.toHaveBeenCalled()`. | PASS |
| C12 | Reject invalid payloads and handle auth and model failure | API, validates queuedStep boundaries, authentication, and model availability | `chat-combinations.spec.ts:704` expects `401`. `:712`, `:719`, and `:726` expect `400` for the queue length, progress, and kind cases. `:732` expects `503`. | PASS |
| C13 | Exercise multi-step intent through both provider adapters | API, extracts multi-step plans across ollama and gemini adapters | `chat-combinations.spec.ts:823`–`:835` assert `200`, `stepProgress: { current: 1, total: 2 }`, and the queued expense. `:839`–`:841` assert both captured schemas have a `steps` property. | PASS |

## Swept existing

- Confirmation scopes reads to the proposal owner, locks the row with `FOR UPDATE` at `api/src/modules/transaction-chat/transaction-chat.service.ts:394`, and refreshes the receipt expiry at line 411 using the 24-hour TTL at line 29. The chat guards concurrent requests at `frontend/src/view/pages/Dashboard/components/ExpenseChat/index.tsx:488` and `:527`.
- The cleanup interval and expiry predicates are in `transaction-chat.service.ts:78`–`:101`. The client holds and advances unprepared steps at `ExpenseChat/index.tsx:449`–`:478`.
- The service logs fixed operational messages at `transaction-chat.service.ts:86` and `:419`.
- The queued income category change was inspected at `transaction-chat.service.ts:350`–`:367`. The known category is required and the selected category ID is checked against income categories before preparation. The named C6 transaction proof exercises an expense.

## Gate

- `TEST_DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' npm --prefix api test -- chat-combinations.spec.ts --reporter=verbose` passed all 35 tests.
- `npm --prefix frontend test -- Dashboard.test.tsx -t 'advances through a multi-action queue one confirmation at a time|auto-advances past read-only and non-auth toggle steps in a queue|cancels remaining queued actions while keeping earlier confirmed steps|halts the action queue when confirming a step fails' --reporter=verbose` passed all four selected tests.
- `git diff --check 5bdc4f3 a1dae4b` passed.
- The completion script reads the in-tree report. This independent report is staged under `/tmp` for the orchestrator to install and validate.
