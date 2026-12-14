# Chat action combinations

Status: proposed behavior for review, December 5, 2026. Multi-action execution is not implemented. This inventory defines expected outcomes before implementation and tests.

## Current behavior and scope

The [intent contract](../api/src/modules/transaction-chat/expense-intent.ts) exposes 19 executable intents and an `unsupported` result. The schema accepts one intent object. The prompt asks the model to reject multiple changes. The [prepare handler](../api/src/modules/transaction-chat/transaction-chat.service.ts) dispatches one intent, and the frontend holds one pending proposal. There is no plan executor.

The [existing integration suite](../api/src/modules/transaction-chat/expense-chat.spec.ts) injects an extractor substitute. It verifies application behavior independently of natural-language extraction. Existing live-model smoke scenarios exercise sequences through separate requests. Neither establishes support for multiple actions in one message. The historical smoke script is `/tmp/fincheck-all-chat-smoke.cjs`, outside the repository.

This inventory covers every ordered pair of current executable intents, including repeated intents: 19 × 19 = 361 pairs. Order matters. The matrix classifies operation types; the entity and lifecycle rules below determine the outcome of a concrete request. It does not enumerate every utterance, database state, or sequence of arbitrary length.

`unsupported` is an interpretation outcome, not an executable action. A sequence containing an unsupported operation belongs to the rejection cases below. Transfers, category creation, recurring transactions, custom account types, receipt capture, and automated credential entry are outside the current action catalog.

Changing two fields on one record is one action. "Change the lunch amount and date" remains `update_transaction`. "Record lunch and show my balance" contains two actions.

## Outcome definitions

| Outcome | Meaning | Financial effects |
| --- | --- | --- |
| Success | Every requested step completed, with results in the requested order | Only explicitly confirmed changes |
| Awaiting clarification | A required field, reference, or intended order is unresolved | No unresolved step runs, and no later step runs |
| Awaiting confirmation | A financial preview or explicit dashboard/session control awaits user approval | No pending financial change is committed |
| Awaiting interface input | A form or filter dialog needs manual input | Later steps remain paused |
| Rejected | The complete request contains a known contradiction, unsupported operation, or forbidden access | No step starts when rejection is known before execution |
| Stopped after partial completion | An earlier step committed, and a later step failed or became invalid | Preserve earlier receipts, list what completed, and stop later steps |
| Canceled | The user cancels the current step or remaining sequence | Preserve completed steps, and cancel all remaining steps |

No match can be a successful empty query. A missing record for an edit or deletion cannot be reported as a completed mutation. Clarification and confirmation are normal states, not server errors.

## Pair classification

These codes describe proposed handling. None claims that the current runtime accepts the pair. All codes inherit authentication, ownership, input validation, and the lifecycle rules below.

| Code | Proposed handling | Conditions |
| --- | --- | --- |
| S | Execute sequentially | Return each result. Repeated reads remain distinct if explicitly requested. Same-state visibility controls can converge to the same state. |
| P | Execute with financial validation and confirmation | Resolve targets and dependencies. Show each financial preview and wait for its confirmation. Entity rules may require clarification or rejection. |
| H | Pause for manual filter input | `open_filters` currently opens the dashboard dialog. It does not apply spoken filter parameters. Resume only after the user returns, with session and target revalidation. Financial steps still require confirmation. |
| T | End with a session action | Complete earlier steps first. Require the explicit session control, clear private conversation state, and open the requested auth form when applicable. An earlier filter dialog still requires a handoff. |
| C | Clarify opposing visibility controls | Without an explicit intermediate purpose or timing, ask which final state is intended. If the user explicitly requests an ordered demonstration, both controls can run in order. |
| X | Reject the requested order | The first step ends the current authenticated session. A later step cannot continue under that identity. Explain the required new session or ask the user to reorder. Do not silently reorder. |

Rows identify the first action. Columns use the same action numbers for the second action. For example, `create_account` → `create_expense` is P; the reverse order is also P but has different data prerequisites.

<!-- BEGIN GENERATED MATRIX -->

| First action / second action | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1. `create_expense` | P | P | P | P | P | P | P | P | P | P | P | P | P | P | H | P | T | T | T |
| 2. `delete_expense` | P | P | P | P | P | P | P | P | P | P | P | P | P | P | H | P | T | T | T |
| 3. `create_income` | P | P | P | P | P | P | P | P | P | P | P | P | P | P | H | P | T | T | T |
| 4. `delete_income` | P | P | P | P | P | P | P | P | P | P | P | P | P | P | H | P | T | T | T |
| 5. `update_transaction` | P | P | P | P | P | P | P | P | P | P | P | P | P | P | H | P | T | T | T |
| 6. `list_transactions` | P | P | P | P | P | S | S | S | S | P | P | P | S | S | H | S | T | T | T |
| 7. `get_balance` | P | P | P | P | P | S | S | S | S | P | P | P | S | S | H | S | T | T | T |
| 8. `list_accounts` | P | P | P | P | P | S | S | S | S | P | P | P | S | S | H | S | T | T | T |
| 9. `list_categories` | P | P | P | P | P | S | S | S | S | P | P | P | S | S | H | S | T | T | T |
| 10. `create_account` | P | P | P | P | P | P | P | P | P | P | P | P | P | P | H | P | T | T | T |
| 11. `update_account` | P | P | P | P | P | P | P | P | P | P | P | P | P | P | H | P | T | T | T |
| 12. `delete_account` | P | P | P | P | P | P | P | P | P | P | P | P | P | P | H | P | T | T | T |
| 13. `show_amounts` | P | P | P | P | P | S | S | S | S | P | P | P | S | C | H | S | T | T | T |
| 14. `hide_amounts` | P | P | P | P | P | S | S | S | S | P | P | P | C | S | H | S | T | T | T |
| 15. `open_filters` | H | H | H | H | H | H | H | H | H | H | H | H | H | H | H | H | T | T | T |
| 16. `view_profile` | P | P | P | P | P | S | S | S | S | P | P | P | S | S | H | S | T | T | T |
| 17. `sign_out` | X | X | X | X | X | X | X | X | X | X | X | X | X | X | X | X | X | X | X |
| 18. `sign_in` | X | X | X | X | X | X | X | X | X | X | X | X | X | X | X | X | X | X | X |
| 19. `register` | X | X | X | X | X | X | X | X | X | X | X | X | X | X | X | X | X | X | X |

<!-- END GENERATED MATRIX -->

The [machine-readable inventory](chat-action-combinations.json) contains one entry per ordered pair. Regenerate with `python3 docs/generate-chat-action-matrix.py`. Check synchronization with `python3 docs/generate-chat-action-matrix.py --check`. The generator fails when the runtime intent catalog changes without a corresponding classification update.

## Entity and dependency rules

These proposed rules apply after the pair classification. Explicitly known contradictions reject the complete request before its first effect. Incomplete details pause the plan for clarification. Each later step resolves its references again after earlier changes.

| Relationship | Concrete condition | Expected result |
| --- | --- | --- |
| Create account → create transaction | The transaction uses the newly created account | P. Confirm account creation, bind its returned ID, then prepare and confirm the transaction. Do not fabricate an ID or prepare against a nonexistent account. |
| Create transaction → create account | The transaction requires that future account | Clarify the order before effects. Reject that order if the user insists. No automatic reordering. |
| Create transaction → create account | The transaction uses an existing account, and the new account is unrelated | P. Both steps can succeed in the stated order. |
| Create → read | The query refers to the newly created entity | Run the read after the confirmed creation. Return the updated state. |
| Read → create | The query precedes the new record | Return the original state first, then preview the creation. Label the read as preceding the change. |
| Update account → use account | The second step refers to the account by its old name or as "that account" | Keep the resolved account ID within this plan. Show the new name in later previews. Ask if the reference could identify another account. |
| Update transaction → update or delete transaction | Both steps explicitly target the same transaction | P. Keep the resolved transaction ID, prepare the second preview from the committed new values, and confirm again. |
| Create → update or delete | Both steps explicitly refer to the created entity | P. Bind the creation receipt ID. Explain both effects. Do not cancel out the user's two operations automatically. |
| Delete account → create or move transaction into account | The destination is the deleted account | Reject before deletion when the dependency is known. An unrelated existing destination can succeed. |
| Delete account → edit or delete linked transaction | The transaction disappears through account deletion | Reject the redundant or impossible second target before effects. An unrelated surviving transaction can succeed. |
| Delete → update or delete | Both steps refer to the same deleted record | Reject before effects. A second deletion is a new requested operation, not a confirmation retry. |
| Delete → create | A new account or transaction deliberately reuses the same name | P when all new values are explicit. Assign a new ID. Do not reconnect old deleted transactions. |
| Delete → read | The query names the deleted target | Return an empty result or an explicit missing-account result. Never invent a zero-balance account. A broader query returns the remaining data. |
| Two creations | Distinct records or an explicit request for two identical entries | P. Two confirmed steps and two distinct receipts. |
| Two similar creations | Wording could be a repeated phrase rather than two intended entries | Clarify the intended number before financial effects. |
| Two edits | Distinct records, or explicit successive changes to one record | P. Preserve order and preview each step. Conflicting final instructions without a clear order require clarification. |
| Read → mutation of results | "List expenses and delete them" refers to a set | Reject or ask the user to narrow to a single target. Query output is limited to 20 rows and cannot define a complete bulk-deletion set. |
| Read → mutation of one result | "Delete that one" has exactly one resolved, owned target | P with an explicit target ID and confirmation. Multiple possible targets require selection. |
| Any pair | A target or selected reference belongs to a different user | Reject without exposing that user's record. No effects. |
| Any pair | A foreign currency, invalid amount, impossible date, unsupported action, or malformed plan is known upfront | Reject or request corrected input before effects. Do not execute only the supported fragment. |
| UI control → financial read | `hide_amounts` precedes an explicit balance query | Preserve the existing scope: the control hides dashboard values. Decide the chat-output privacy rule before accepting this case in the final test contract. |

Account deletion includes linked transactions. Transaction edits can move records between accounts, dates, and categories. These relationships are relevant even when the two intent names differ.

## Sequence and failure rules

The following are proposed product rules, not guarantees of the current single-action implementation.

1. Interpret and validate the complete request before effects. Show the ordered steps and unresolved dependencies. Never silently discard a requested action.
2. Resolve ambiguity before execution when it is already detectable. A dependency on a prior creation can remain symbolic until that step returns an ID.
3. Preserve the requested order. Resolve a reference from earlier results only within the same plan and signed-in identity.
4. Wait for explicit confirmation of every financial change. The original message does not authorize a preview that the user has not reviewed.
5. Prepare dependent financial previews after the preceding commit. Recheck ownership, record values, linked transactions, dates, account and category validity, and expiry at confirmation.
6. When a step fails, stop all later steps. Report which steps committed and which did not run. Do not claim the complete request succeeded.
7. Do not roll back a previously confirmed step automatically. Database atomicity applies to each confirmed operation and its receipt. Any promise of whole-plan atomicity requires a separate design decision.
8. When the user cancels, cancel the current and remaining steps. Earlier confirmed changes remain visible in the completion record.
9. Retry an uncertain confirmation using the same proposal ID while its receipt is retained. Never replay completed steps to retry a later step. A newly sent identical message is not automatically the same operation.
10. Revalidate after a lost session, reload, or interface handoff. A sequence cannot continue under a different user. Resuming after reload is not part of the current persisted contract.
11. Treat sign-out, sign-in navigation, and registration navigation as terminal controls. The chat cannot automatically log in or create an authenticated account through these intents.
12. For three or more actions, check the complete plan for dependencies, conflicting targets, and terminal controls. Adjacent pair validity alone does not prove whole-plan validity.

Example of a longer invalid plan: create account A → delete account A → record lunch in A. The final destination has been deleted even though every step type exists. No known-invalid plan starts executing.

## Representative requests and expected outcomes

These are acceptance examples for the proposed behavior. They have not been executed as multi-action tests.

| ID | Request | Setup | Expected outcome |
| --- | --- | --- | --- |
| E01 | "Crie a conta Viagem e registre R$ 50 de almoço hoje nela." | New account name and resolvable expense category | Two previews in order. The expense uses the confirmed new account ID. |
| E02 | "Registre R$ 50 de almoço hoje em Viagem e depois crie Viagem." | Viagem does not exist | Clarify order before any write. |
| E03 | "Registre R$ 50 de almoço hoje na Carteira e mostre o saldo." | Carteira starts at R$ 100 | Confirm expense, then show R$ 50. |
| E04 | "Mostre o saldo da Carteira e registre R$ 50 de almoço hoje nela." | Carteira starts at R$ 100 | Show R$ 100, then confirm expense. |
| E05 | "Exclua Viagem e registre R$ 50 de almoço nela." | Viagem exists | Reject dependency before deletion. |
| E06 | "Exclua Viagem e registre R$ 50 de almoço na Carteira." | Both exist | Confirm each change. Expense uses Carteira. |
| E07 | "Exclua Viagem e apague o almoço que está nela." | Lunch belongs to Viagem | Reject the second target dependency before deletion. |
| E08 | "Mude o almoço para R$ 60 e depois apague esse almoço." | One matching expense | Two confirmations using the same transaction ID and updated values. |
| E09 | "Apague o almoço e depois mude o valor dele para R$ 60." | One matching expense | Reject before deletion. |
| E10 | "Registre dois cafés de R$ 10 cada hoje na Carteira." | Valid account and category | Two intended entries, two confirmations, two receipts. |
| E11 | "Liste as despesas de novembro e as receitas de dezembro." | Calendar and time zone fixed | Two labeled results with separate filters. |
| E12 | "Liste as despesas de novembro e apague todas." | More than one matching expense | Bulk mutation is unsupported. No partial deletion. |
| E13 | "Mude o valor e a data do almoço para R$ 60 e 03/12/2026." | One matching expense | One action and one confirmation. |
| E14 | "Saia da conta e mostre meu saldo." | Signed-in user | Reject requested order. No automatic new login. |
| E15 | "Mostre meu saldo e saia da conta." | Signed-in user | Return balance, then offer explicit sign-out. Clear private conversation state when accepted. |
| E16 | "Abra os filtros e registre o almoço na Carteira." | Expense fields incomplete | Pause for interface input, then clarify missing fields. No invented amount or date. |
| E17 | "Oculte os valores e mostre os valores." | No intermediate purpose stated | Clarify intended final visibility. |
| E18 | "Registre o almoço e depois o jantar." | Lunch commits, dinner confirmation fails | Report lunch completed and dinner failed. Retry dinner with its existing proposal when appropriate. Never duplicate lunch. |
| E19 | "Registre o almoço e depois o jantar." | User cancels lunch preview | Cancel the remaining sequence. No entries created. |
| E20 | "Crie Viagem e registre o almoço nela." | Account commits, user cancels expense | Keep Viagem. Report expense canceled. |
| E21 | "Registre o almoço e depois mostre meu perfil." | Session expires before confirmation | No pending write. Stop and require authentication. |
| E22 | "Registre R$ 50 de almoço e transfira R$ 100." | Transfer operation unsupported | Reject complete request before any write. |
| E23 | "Crie Viagem, exclua Viagem e registre o almoço nela." | Explicit references to the same account | Reject complete plan because the final destination is deleted. |
| E24 | "Registre o almoço na Carteira e o jantar na Reserva." | First target is owned, second is foreign | Reject without exposing the foreign target. No first-step write. |
| E25 | "Renomeie Viagem para Férias e mostre o saldo dessa conta." | One owned account | Confirm rename, then query the same account ID using its new name. |

## Test design after rule review

Dependency injection makes the executor deterministic. A fake extractor can return an ordered plan with two actions, an ambiguous plan, an unsupported operation, or invalid structured output. The existing extractor contract must change before those plans can reach a real executor.

| Layer | Controlled input | Evidence |
| --- | --- | --- |
| Interpretation contract | Model-output fixtures, including malformed arrays and missing or extra steps | Validation accepts only supported structures. No action disappears silently. |
| Orchestration integration | Injected extractor, real handlers, isolated PostgreSQL data | Order, target IDs, previews, receipts, balances, record counts, ownership, and cancellation match this document. |
| Frontend | API fixtures for plan states and failures | User sees every step, current confirmation, completed changes, pending input, and partial failure. |
| Real-model evaluation | Matched Portuguese and English compound requests | The configured model produces the intended plan, order, references, or rejection. Mocked intent output cannot prove language understanding. |

For every ordered pair, instantiate its classification and applicable entity rules. Cover same target, different targets, dependent target, missing target, ambiguous target, and foreign target where meaningful. A mutation pair needs concrete database fixtures; 361 generated labels alone are not 361 verified behaviors.

For writes, vary confirm, cancel, expiry, stale data, concurrent confirmation, lost response, and failure before commit. Cover first-step failure and second-step failure separately. Hold user identity, local calendar, and model output fixed when testing the application rules. Reuse the existing leap-day and month/year boundary cases for date-sensitive dependencies.

Natural-language rejection also needs real-model cases. Mocking `unsupported` proves the application's response to that intent, not that a compound sentence reliably produces it. Prompt injection examples must exercise interpretation and backend enforcement separately.

## Decisions still open

The matrix is a reviewable proposal. In particular, these choices need agreement before the acceptance expectations become binding:

| Decision | Proposed default | Consequence |
| --- | --- | --- |
| Confirmation granularity | One confirmation per financial operation | Dependent previews use committed state. |
| Failure after a commit | Stop remaining steps and keep completed changes | No claim of whole-plan rollback. |
| Opposing UI instructions | Clarify unless intermediate intent is explicit | Do not silently discard one instruction. |
| Filter handoff | Pause until the user returns | Requires resume behavior beyond the current modal flow. |
| Hidden dashboard values and chat output | Keep the current dashboard scope pending a separate privacy decision | Explicit balance queries currently return amounts. Masking chat output would change this behavior. |
| Maximum plan length | Undecided | Pair coverage does not establish a safe runtime limit. Longer plans need complete dependency checks. |

This mapping does not introduce runtime behavior, new financial operations, or test-suite results.
