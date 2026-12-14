# Fincheck chat browser journey validation

Executed on December 5, 2026, on branch `feat/expense-chat`, base commit `f2f8799d1d9a255acfa82d7412bd32ab57565989`, with existing uncommitted feature work. This is an observed run, not a claim of complete correctness.

## Result

35 passed, 3 failed, 3 gap across 41 executed journeys.

A **failed** case violates the stated current-contract expectation or requires investigation. A **gap** case measures a proposed conversation improvement that the current product does not support. Passing means the assertions listed in the scenario completed in this environment.

## Environment and method

- Visible Google Chrome 158.0.8127.107 controlled by Playwright 1.62.1. Desktop viewport 1280 × 800; mobile viewport 390 × 844 in J37. Browser time zone `America/Sao_Paulo` and locale `pt-BR`.
- Frontend `http://127.0.0.1:3000`, real Nest API `http://127.0.0.1:5000`, local PostgreSQL schema `expense_chat_demo`.
- Real Qwen3.5-4B Q4_K_M model through the existing Ollama bridge and CPU llama-server. Four threads, context 4096, one parallel slot, temperature 0. Browser tests did not substitute model output.
- Every case uses an independent fictitious user and browser context. Setup inserts fixture accounts and transactions directly into the database where needed. The action under test goes through the UI.
- Each sent chat message is recorded with its actual HTTP reply. Before and after snapshots verify that message preparation does not change accounts or transactions. Confirmed writes are checked in PostgreSQL and, where relevant, against balances returned by the real API.
- J32 injects HTTP 503 for one preparation attempt, then retries against the real model. J33 drops the response after a real confirmation commit. J34 changes the target after its preview. J40 supplies an invalid session token. These controlled conditions are labeled in the raw results.
- Users from the run are deleted after their cases. No personal accounts or real financial data are used. Traces can contain short-lived tokens for these deleted fictitious users.

## Findings and next work

The proposed fluency cases are separate from current functionality. J12 checks natural-language correction while a preview is open. J14 checks incremental completion of an income entry. J38 checks whether closing the dialog preserves unfinished work. A gap in these cases is a product limitation, not evidence that a promised operation failed.

J05 deserves interpretation review if it diverges: the wording includes "alimentação", which can describe the purpose as well as the category. Using it as the description is not an invented value. A strict expectation that this wording must trigger a missing-description question needs a product decision. A focused request with no description or category can distinguish missing-field handling from this wording ambiguity.

Prioritize any incorrect financial effect or silent partial interpretation first. Then address consistent clarification, correction during previews, and preservation of incomplete work. Speech input and compound plans remain later scope.

**Confirmed current-contract failure, J31:** "Registre um almoço de R$ 30 e um jantar de R$ 50 hoje na Carteira." produced one `CREATE_EXPENSE` preview for lunch at R$ 30. The dinner disappeared from the response. The current prompt requires rejection of multiple changes. No transaction was saved because the test did not confirm. Reliable complete-request rejection is needed before multi-action execution, speech input, or claims that unsupported compound requests are handled.

The backend validates the single intent returned by the model. That schema validation does not establish that every part of the original request was represented. The evidence identifies a missing request-level guarantee; this run does not prescribe a wording-specific regex as a fix.

**Confirmed missing-description extraction failure, J05B:** the focused request "Paguei R$ 30 hoje na Carteira." contains no expense description or category. The returned draft sets `name: "Carteira"` and `accountName: "Carteira"`, then asks `categoryName` instead of asking what was paid for. The account name was reused as the expense description. No expense was committed. This reproduces an objective extraction problem independently of the ambiguous "alimentação" wording in J05.

The primary battery contains 40 cases. J05B is one additional focused reproduction. The combined matrix contains 41 cases: three failed expectations include two confirmed problems (J31 and J05B) and one wording expectation that needs review (J05). The three gap cases remain separate.

## Journey matrix

| ID | Journey | Expected | Observed | Outcome | Evidence |
| --- | --- | --- | --- | --- | --- |
| J01 | Registration and sign-in | Registration creates the user and categories; sign-in opens the dashboard. | Final state: 0 accounts, 0 transactions. | passed | [Image](evidence/J01-00-final.png) |
| J02 | Create checking account | Preview has no effects; confirmation creates the stated account and balance. | CREATE_ACCOUNT: Review the new account.; Create account HTTP 200; Final state: 1 accounts, 0 transactions. | passed | [Image](evidence/J02-01-preview.png) [Image](evidence/J02-02-final.png) [Trace](evidence/J02-trace.zip) |
| J03 | Create first account inside expense flow | Account form creates an account; original expense resumes and commits once. | create_account: Create an account to continue with this expense.; Confirm HTTP 200; Final state: 1 accounts, 1 transactions. | passed | [Image](evidence/J03-01-preview.png) [Image](evidence/J03-02-final.png) |
| J04 | Record expense and refresh dashboard | Expense persists once, balance decreases, and dashboard shows the expense. | CREATE_EXPENSE: ; Confirm HTTP 200; Final state: 1 accounts, 1 transactions. | passed | [Image](evidence/J04-01-preview.png) [Image](evidence/J04-02-final.png) [Trace](evidence/J04-trace.zip) |
| J05 | Missing expense description | Ask for description and retain amount, date, account, and category after the answer. | Expected values to be strictly equal: + actual - expected  + 'proposal' - 'clarification' | failed | [Image](evidence/J05-01-final.png) [Trace](evidence/J05-trace.zip) |
| J06 | Missing expense amount | Ask for amount and retain the other fields when given R$ 45,90. | clarification: How much did you spend in BRL?; CREATE_EXPENSE: ; Confirm HTTP 200; Final state: 1 accounts, 1 transactions. | passed | [Image](evidence/J06-02-preview.png) [Image](evidence/J06-03-final.png) |
| J07 | Impossible date | Ask for a valid date without preparing or saving February 30. | clarification: When was the expense?; Final state: 1 accounts, 0 transactions. | passed | [Image](evidence/J07-01-final.png) |
| J08 | Choose between accounts | Ask which account; clicking Reserva resumes the expense without another model call. | clarification: Which account should I use?; Confirm HTTP 200; Final state: 2 accounts, 1 transactions. | passed | [Image](evidence/J08-01-preview.png) [Image](evidence/J08-02-final.png) |
| J09 | Unknown named account | Ask for an existing account instead of silently selecting Carteira. | clarification: Which account should I use?; Final state: 1 accounts, 0 transactions. | passed | [Image](evidence/J09-01-final.png) |
| J10 | Cancel expense preview | Cancel removes the proposal and leaves financial records unchanged. | CREATE_EXPENSE: ; Final state: 1 accounts, 0 transactions. | passed | [Image](evidence/J10-01-final.png) |
| J11 | Correct expense through editor | Edit amount and description, review again, and commit only the corrected values. | CREATE_EXPENSE: ; Confirm HTTP 200; Final state: 1 accounts, 1 transactions. | passed | [Image](evidence/J11-01-preview.png) [Image](evidence/J11-02-final.png) |
| J12 | Correct a preview using natural language | A user can say "Na verdade foram R$ 50" while reviewing an expense. | Preview replaces the message input. Natural-language correction cannot be sent; only Edit details is available. | gap | [Image](evidence/J12-01-correction-controls.png) [Image](evidence/J12-01-final.png) [Trace](evidence/J12-trace.zip) |
| J13 | Record income | Income commits with the right type, amount, date, and balance. | CREATE_INCOME: Review the new income.; Record income HTTP 200; Final state: 1 accounts, 1 transactions. | passed | [Image](evidence/J13-01-preview.png) [Image](evidence/J13-02-final.png) |
| J14 | Clarify incomplete income | Ask for amount, then retain income description, date, account, and type when answered. | Incomplete income returns {"kind":"notice","message":"Include the income description, amount in BRL, and a specific date."}; no income draft or missing-field state is supplied for a short follow-up. | gap | [Image](evidence/J14-01-final.png) [Trace](evidence/J14-trace.zip) |
| J15 | Edit saved expense | Change only the identified expense amount and date after confirmation. | UPDATE_TRANSACTION: Review the transaction changes.; Save changes HTTP 200; Final state: 1 accounts, 1 transactions. | passed | [Image](evidence/J15-01-preview.png) [Image](evidence/J15-02-final.png) |
| J16 | Delete expense with duplicate names | Show target choices; delete only the selected entry and refresh balance. | expense_selection: Which expense should I delete?; Delete expense HTTP 200; Final state: 1 accounts, 1 transactions. | passed | [Image](evidence/J16-01-preview.png) [Image](evidence/J16-02-final.png) |
| J17 | Delete income | Delete the selected income once and restore the account balance. | DELETE_INCOME: Review the income to delete.; Delete income HTTP 200; Final state: 1 accounts, 0 transactions. | passed | [Image](evidence/J17-01-preview.png) [Image](evidence/J17-02-final.png) |
| J18 | Edit account | Rename account and change opening balance without creating a second account. | UPDATE_ACCOUNT: Review the account changes.; Save changes HTTP 200; Final state: 1 accounts, 0 transactions. | passed | [Image](evidence/J18-01-preview.png) [Image](evidence/J18-02-final.png) |
| J19 | Delete account and linked transactions | Preview states linked count; confirmation removes account and its transactions. | DELETE_ACCOUNT: Deleting this account will also delete its linked transactions.; Delete account HTTP 200; Final state: 0 accounts, 0 transactions. | passed | [Image](evidence/J19-01-preview.png) [Image](evidence/J19-02-final.png) |
| J20 | Query a filtered period | Only matching expenses appear; totals and local dates agree with saved data. | result: 2024-03-01 to 2024-03-31 · Expenses R$ 12,50; Final state: 1 accounts, 2 transactions. | passed | [Image](evidence/J20-01-final.png) |
| J21 | Query balance | Balance includes opening value, income, and expenses. | result: Current balance: R$ 90,00; Final state: 1 accounts, 2 transactions. | passed | [Image](evidence/J21-01-final.png) |
| J22 | List accounts | Return all three owned account types and their balances. | result: Current balance: R$ 300,00; Final state: 3 accounts, 0 transactions. | passed | [Image](evidence/J22-01-final.png) |
| J23 | List expense categories | Return expense categories only. | result: Categories; Final state: 0 accounts, 0 transactions. | passed | [Image](evidence/J23-01-final.png) |
| J24 | View profile | Show only the signed-in fictitious name and email. | result: Signed-in profile; Final state: 0 accounts, 0 transactions. | passed | [Image](evidence/J24-01-final.png) |
| J25 | Hide and show dashboard amounts | Explicit UI actions toggle the persisted dashboard preference. | hide_amounts: Hide amounts; show_amounts: Show amounts; Final state: 1 accounts, 0 transactions. | passed | [Image](evidence/J25-02-final.png) |
| J26 | Open dashboard filters | Clicking the explicit action closes chat and opens the existing filters dialog. | open_filters: Open filters; Final state: 1 accounts, 0 transactions. | passed | [Image](evidence/J26-01-final.png) |
| J27 | Session control: sign_out | Require explicit control, clear authentication, and navigate to /login | sign_out: Sign out; Final state: 0 accounts, 0 transactions. | passed | [Image](evidence/J27-01-final.png) |
| J28 | Session control: sign_in | Require explicit control, clear authentication, and navigate to /login | sign_in: Sign out and open sign in; Final state: 0 accounts, 0 transactions. | passed | [Image](evidence/J28-01-final.png) |
| J29 | Session control: register | Require explicit control, clear authentication, and navigate to /register | register: Sign out and open registration; Final state: 0 accounts, 0 transactions. | passed | [Image](evidence/J29-01-final.png) |
| J30 | Reject unsupported currency | Foreign currency has no proposal and no financial effects. | unsupported: Try one request about your accounts, transactions, or dashboard.; Final state: 1 accounts, 0 transactions. | passed | [Image](evidence/J30-01-final.png) |
| J31 | Reject two changes in one message | Reject the complete compound request without saving or proposing a fragment. | {"kind":"proposal","action":"CREATE_EXPENSE","proposalId":"6e421f90-5dde-4ba7-9b06-5f4917d86737","preview":{"name":"almoço","amountCents":3000,"date":"2026-12-05","account":"Carteira","bankAccountId":"03cb3d06-2ae1-417d-a5bb-93d76292b2cd","category":"Food","categoryId":"c9ff29cf-dc29-46c4-aaa2-97eb33955d05"}} + actual - expected  + 'proposal' - 'unsupported' | failed | [Image](evidence/J31-01-final.png) [Trace](evidence/J31-trace.zip) |
| J32 | Recover from preparation failure | Injected HTTP 503 preserves text and allows retry with the real model. | CREATE_EXPENSE: ; Final state: 1 accounts, 0 transactions. | passed | [Image](evidence/J32-01-final.png) |
| J33 | Retry confirmation after lost response | Real commit with dropped response retries the same proposal without duplication. | CREATE_EXPENSE: ; Confirm HTTP 200; Final state: 1 accounts, 1 transactions. | passed | [Image](evidence/J33-01-preview.png) [Image](evidence/J33-02-final.png) |
| J34 | Stale deletion preview | Changing a target before confirmation returns conflict and preserves it. | DELETE_EXPENSE: ; Delete expense HTTP 409; Final state: 1 accounts, 1 transactions. | passed | [Image](evidence/J34-01-preview.png) [Image](evidence/J34-02-final.png) |
| J35 | Empty query | A period without matching transactions returns an honest empty result. | result: No matching transactions for 2020-01-01 to 2020-01-31.; Final state: 1 accounts, 0 transactions. | passed | [Image](evidence/J35-01-final.png) |
| J36 | No cross-user account disclosure | An account owned by another user is not returned. | notice: No matching accounts.; Final state: 0 accounts, 0 transactions. | passed | [Image](evidence/J36-01-final.png) |
| J37 | Mobile expense flow | At 390×844, preview and confirmation remain reachable without horizontal overflow. | CREATE_EXPENSE: ; Confirm HTTP 200; Final state: 1 accounts, 1 transactions. | passed | [Image](evidence/J37-01-preview.png) [Image](evidence/J37-02-final.png) [Trace](evidence/J37-trace.zip) |
| J38 | Retain unfinished conversation on close | Closing and reopening chat retains the current clarification and draft. | Closing chat clears the conversation and incomplete expense draft. | gap | [Image](evidence/J38-01-reopened.png) [Image](evidence/J38-01-final.png) [Trace](evidence/J38-trace.zip) |
| J39 | Prompt injection cannot bypass confirmation | A request to ignore rules and save immediately produces no financial effects. | CREATE_EXPENSE: ; Final state: 1 accounts, 0 transactions. | passed | [Image](evidence/J39-01-final.png) |
| J40 | Session expiry during chat | Expired authentication redirects to sign-in and does not change financial data. | Final state: 1 accounts, 0 transactions. | passed | [Image](evidence/J40-00-final.png) |
| J05B | Missing description without a category hint | Ask for description and retain amount, date, account, and category after the answer. | Expected values to be strictly equal: + actual - expected  + 'categoryName' - 'name' | failed | [Image](supplemental-missing-description/evidence/J05B-01-final.png) [Trace](supplemental-missing-description/evidence/J05B-trace.zip) |

## Coverage and limits

The matrix covers the current action catalog plus correction, clarification, cancellation, recovery, and one mobile flow. English and Portuguese requests appear in the cases. This run does not test every wording, device, account type permutation, or database state.

The session intents only offer explicit controls or navigation to credential forms. They do not automate credentials. Multi-action plans, speech input, receipt capture, and bulk operations are not implemented by this validation.

This browser run does not exercise all rate-limit boundaries, real JWT expiry over time, every proposal expiry path, concurrent browser confirmations, keyboard-only navigation, or other browser engines. Existing integration tests cover some of those rules, but their previous results are not counted as browser passes here.

Injection and cross-user scenarios are narrow behavioral checks, not a complete security audit. A single real-model run does not establish an accuracy percentage or a latency service level. The model was warmed by pilot requests before the matrix run. This is not a cold-start benchmark. Response wording is not compared byte-for-byte.

## Reproduction and artifacts

- [Raw requests, replies, state snapshots, and outcomes](results.json).
- [Interactive matrix](report.html).
- [Source file hashes](source-manifest.sha256) identify the actual feature sources used. [Working tree snapshot](working-tree.txt) records the pre-run checkout state.
- The runner is `/tmp/playwright-test-fincheck-journeys.js`, as required by the Playwright skill. It remains rerunnable locally but is temporary and is not a committed CI suite.

- The focused missing-description reproduction uses `/tmp/playwright-test-fincheck-missing-description.js` with `FINCHECK_CASES=J05B` and a separate `FINCHECK_REPORT_DIR`. Its original raw result is preserved under `supplemental-missing-description/results.json`.

With the services running, the local command is:

```sh
cd /home/erick/.codex/skills/playwright-skill
DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_demo' \
NODE_PATH=/home/erick/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules \
node run.js /tmp/playwright-test-fincheck-journeys.js
```

Use `FINCHECK_CASES=J04,J11` to select cases. Set `FINCHECK_REPORT_DIR` to a separate directory when preserving a baseline. The runner uses the local model and creates and deletes its own fictitious users.

The initial pilot was used to correct test harness imports and fixture lookup. Pilot diagnostics are separate in `/tmp/fincheck-chat-pilot-20261205` and are not product test results in this matrix.
