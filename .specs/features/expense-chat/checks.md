# Expense chat checks

Profile: light
Plan: `.specs/features/expense-chat/plan.md`

Scope confirmed for recording one expense. Deletion is a follow-up. API proofs ran against a disposable PostgreSQL schema. Dashboard scenarios ran at a 390px viewport with the actual API and an Ollama-compatible fixture. Provider adapter proofs simulate provider responses.

## Checks

API proofs use the existing Jest command, the real NestJS HTTP app, and a disposable PostgreSQL database. Simulated model responses keep the financial workflow tests repeatable. Provider contract tests use controlled local endpoints and assert outbound requests. Dashboard scenarios are manual browser checks against seeded data because the frontend has no test runner.

### S1. Record an expense

**C1** - A fresh chat displays an empty composer and a sample expense request (AC 1).
Proof: Dashboard scenario #C1. Exercise the condition in this check and inspect its visible result or the retried request.

**C2** - With a message or confirmation in flight, the matching submit control is disabled and the panel shows a pending state in both cases (AC 2).
Proof: Dashboard scenario #C2. Exercise the condition in this check and inspect its visible result or the retried request.

**C3** - A missing account or two matching accounts yields a clarification with no confirmation card in each case (AC 3).
Proof: Dashboard scenario #C3. Exercise the condition in this check and inspect its visible result or the retried request.

**C4** - A complete expense request shows the description, R$ 45,90, date, account, and category in the preview (AC 4).
Proof: Dashboard scenario #C4. Exercise the condition in this check and inspect its visible result or the retried request.

**C5** - Preparing a create proposal leaves the transaction count and balance unchanged (AC 5).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat prepare leaves financial records unchanged$"`

**C6** - Confirming a create proposal returns 200 and writes one OUTCOME expense with the proposed description, amount, date, account, and category (AC 6).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat confirm creates one proposed expense$"`

**C7** - After successful creation, the visible current-month list and account balance reflect the committed mutation (AC 7).
Proof: Dashboard scenario #C7. Exercise the condition in this check and inspect its visible result or the retried request.

**C8** - A timed-out or invalid model response shows retry and no confirmation card in either case (AC 8).
Proof: Dashboard scenario #C8. Exercise the condition in this check and inspect its visible result or the retried request.

**C9** - A request to edit an expense shows the supported actions and offers no confirmation card (AC 9).
Proof: Dashboard scenario #C9. Exercise the condition in this check and inspect its visible result or the retried request.

### S2. Cancel or replace a preview

**C14** - A changed or removed account or category yields 409 when the saved preview is confirmed, with no mutation from that proposal (AC 14).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat confirm rejects stale previews$"`

**C15** - Cancel dismisses the card and clears its local draft (AC 10).
Proof: Dashboard scenario #C15. Exercise the condition in this check and inspect its visible result or the retried request.

### S3. Recover and preserve account boundaries

**C16** - Both chat routes return 401 to requests without a valid user session (AC 16).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat chat requires authentication$"`

**C17** - After a 401 response, the dashboard follows the existing sign-in flow (AC 16).
Proof: Dashboard scenario #C17. Exercise the condition in this check and inspect its visible result or the retried request.

**C18** - Confirming a valid proposal ID belonging to another user returns 404 and leaves transactions unchanged (AC 17).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat confirm hides foreign proposals$"`

**C19** - Matching accounts and categories seeded for a second user are excluded from clarification and selection results (AC 18).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat chat only resolves records owned by the signed in user$"`

**C20** - Two concurrent confirmations and a later retry of one proposal return the same outcome and apply exactly one mutation for a create proposal (AC 19).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat confirm commits once and replays the receipt$"`

**C21** - A retained, unconfirmed expired proposal returns 409 and leaves transactions unchanged (AC 20).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat confirm rejects expired proposals$"`

**C22** - After the configured interpretation limit is consumed, the next request from that user returns 429 (AC 21).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat messages applies a per user limit$"`

**C23** - A rate-limit error offers a later retry in the dashboard (AC 21).
Proof: Dashboard scenario #C23. Exercise the condition in this check and inspect its visible result or the retried request.

**C24** - A forced failure between the financial write and receipt storage returns 500 and rolls back both changes (AC 22).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat confirm rolls back mutation and receipt$"`

**C25** - After a server error or lost confirmation response the retry uses the same proposal ID (AC 23).
Proof: Dashboard scenario #C25. Exercise the condition in this check and inspect its visible result or the retried request.

**C26** - Local inference calls the configured local endpoint without hosted credentials (AC 24).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat messages routes local inference to its configured endpoint$"`

**C27** - Changing the configured adapter keeps the same successful message and confirmation response contracts (AC 25).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat chat contract is shared across provider adapters$"`

**C28** - An unreachable local endpoint returns 503 with zero hosted-provider calls (AC 26).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat messages does not fall back to hosted inference$"`

**C29** - Missing message data returns 400 at POST /transaction-chat/messages (Surface).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat messages rejects an invalid payload$"`

**C30** - A malformed proposal ID returns 400 at POST /transaction-chat/proposals/:proposalId/confirm (Surface).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat confirm rejects a malformed proposal id$"`

**C31** - An unrecognized, well-formed proposal ID returns 404 (Surface).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat confirm returns not found for an unknown proposal$"`

**C32** - The configured cleanup removes an expired pending proposal and a receipt past retention, while preserving a current pending proposal and a recent receipt (Assumptions).
Proof: `npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts -t "^Expense chat proposal cleanup retains only current records$"`

## Coverage

| Set (size) | Member to proof | Unproven |
| --- | --- | --- |
| POST /transaction-chat/messages statuses (5) | 200 C27 · 400 C29 · 401 C16 · 429 C22 · 503 C28 | - |
| POST /transaction-chat/proposals/:proposalId/confirm statuses (6) | 200 C6 · 400 C30 · 401 C16 · 404 C18 and C31 · 409 C14 and C21 · 500 C24 | - |
| Confirmed action (1) | `CREATE_EXPENSE` C6 | - |
| Decisions in Landing (3) | atomic confirmation C20 and C24 · durable proposal C20 and C32 · provider boundary C26–C28 | - |
| Relations (2) | user-owned proposals C18 · user-owned transactions C6 and C19 | - |
| Dashboard states (6) | empty C1 · pending C2 · clarification C3 · preview C4 · failure C8 and C23 · unauthorized C17 | - |
| Provider results (3) | valid C27 · invalid C8 · timeout C8 | - |
| Proposal lifecycle (3) | pending C5 · committed and retried C20 · expired and removed C21 and C32 | - |

## Swept

- validation: C3, C8, C29, C30
- failure modes: C24, C25
- idempotency: C20
- authorization: C16–C19, C22
- concurrency: C14, C20
- data lifecycle: C21, C32
- dependency failure: C8, C28
- state transitions: C5, C6, C15
- observability: n/a - the current spec does not require specific log or metric output.

## Handoff

- The directly related tracked transaction, app assembly, schema, package, and dashboard files measured 21,624 bytes. At four bytes per token, this is about 5.4k tokens of existing code. Reserving three times that reference size for new files and proofs gives about 21.6k tokens combined, under the default 150k budget. One builder.
