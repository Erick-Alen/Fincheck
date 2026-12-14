# Fincheck chat correction validation

December 5, 2026. Branch `feat/expense-chat`, base commit `f2f8799d1d9a255acfa82d7412bd32ab57565989`, with the existing uncommitted feature and these corrections. The source manifest identifies the tested files.

## Observed result

Executed 41 browser journeys: 41 passed.

The [baseline report](../2026-12-05-chat/report.md) is preserved. This run repeats its cases with stronger assertions for natural-language correction and income completion. Passing is limited to the listed inputs, model, and environment.

## Corrections

| Finding | Change | Regression evidence |
| --- | --- | --- |
| Compound request silently omitted dinner | Required `scope` reports single or multiple operations. The backend rejects a multiple-operation result before preparing a mutation. | J31 and whole-request API regressions. |
| An account rename could also change unrequested type, color, or balance | Ground account changes in stated values. Preserve existing metadata when the model supplies defaults that the user did not ask for. Explicit zero and signed opening balances remain supported. | J18 and API regressions for invented defaults and an explicit zero balance. |
| A model-guessed account selected a real account without being mentioned | Require a literal account reference in the message. Preserve a prior draft account or ask for a selection. Queries also discard unmentioned account filters. | J08 and the account-source API regressions. |
| Missing description reused the account name | Null missing descriptions in the prompt. Treat a model-supplied name matching the account as ambiguous unless the user explicitly answered the description question. | J05, J05B, API regression including an explicit same-name reply. |
| A value from a prompt example could fill an unspecified amount | For new entries, compare the extracted value with recognized numeric money expressions in the current message. Missing or unsupported numeric evidence requires clarification. | J06, J14, J38, monetary parsing and invented-amount API regressions. |
| Expense preview could not be corrected by text | Keep a correction composer available. Send the current draft with an explicit correction flag. Interpret changed fields as a new expense preview, including when the model calls the change `update_transaction`. | J12 checks amount, unchanged name, account, date, no preparation writes, confirmation, and final balance. |
| Income completion lost previous fields | Retain the creation kind and draft across focused questions. An explicit switch between expense and income clears the old draft. | J14 confirms income type, source name, amount, and balance. API regression verifies switching does not reuse the expense amount. |
| Closing the chat discarded unfinished work | Closing the dialog preserves component state. Authentication changes still unmount the dashboard. | J38 and the frontend close/reopen regression. |

## Checks outside the browser matrix

- API: `TEST_DATABASE_URL=... npm test`, 91 tests passed across five files.
- Frontend: `npm test`, 20 tests passed across two files.
- API and frontend production builds passed.
- Scoped ESLint passed for the changed chat code. `git -c core.whitespace=cr-at-eol diff --check` passed.
- Existing non-blocking frontend warnings concern Browserslist data and a Tailwind utility with an invalid theme value.
- The new frontend regressions failed before the UI changes. The initial whole-request tests also failed before scope enforcement. Integration tests verify the backend effects independently of the language model.

## Browser matrix

| ID | Journey | Expected | Observed | Result | Evidence |
| --- | --- | --- | --- | --- | --- |
| J01 | Registration and sign-in | Registration creates the user and categories; sign-in opens the dashboard. | Final database state: 0 account(s), 0 transaction(s). | passed | [Image](evidence/J01-00-final.png) |
| J02 | Create checking account | Preview has no effects; confirmation creates the stated account and balance. | CREATE_ACCOUNT: Review the new account.; Create account: HTTP 200; Final database state: 1 account(s), 0 transaction(s). | passed | [Image](evidence/J02-01-preview.png) [Image](evidence/J02-02-final.png) [Trace](evidence/J02-trace.zip) |
| J03 | Create first account inside expense flow | Account form creates an account; original expense resumes and commits once. | create_account: Create an account to continue with this expense.; Confirm: HTTP 200; Final database state: 1 account(s), 1 transaction(s). | passed | [Image](evidence/J03-01-preview.png) [Image](evidence/J03-02-final.png) |
| J04 | Record expense and refresh dashboard | Expense persists once, balance decreases, and dashboard shows the expense. | CREATE_EXPENSE: ; Confirm: HTTP 200; Final database state: 1 account(s), 1 transaction(s). | passed | [Image](evidence/J04-01-preview.png) [Image](evidence/J04-02-final.png) [Trace](evidence/J04-trace.zip) |
| J05 | Missing expense description | Ask for description and retain amount, date, account, and category after the answer. | clarification: What did you pay for?; CREATE_EXPENSE: ; Confirm: HTTP 200; Final database state: 1 account(s), 1 transaction(s). | passed | [Image](evidence/J05-02-preview.png) [Image](evidence/J05-03-final.png) |
| J05B | Missing expense description | Ask for description and retain amount, date, account, and category after the answer. | clarification: What did you pay for?; CREATE_EXPENSE: ; Confirm: HTTP 200; Final database state: 1 account(s), 1 transaction(s). | passed | [Image](evidence/J05B-02-preview.png) [Image](evidence/J05B-03-final.png) |
| J06 | Missing expense amount | Ask for amount and retain the other fields when given R$ 45,90. | clarification: How much did you spend in BRL?; CREATE_EXPENSE: ; Confirm: HTTP 200; Final database state: 1 account(s), 1 transaction(s). | passed | [Image](evidence/J06-02-preview.png) [Image](evidence/J06-03-final.png) |
| J07 | Impossible date | Ask for a valid date without preparing or saving February 30. | clarification: When was the expense?; Final database state: 1 account(s), 0 transaction(s). | passed | [Image](evidence/J07-01-final.png) |
| J08 | Choose between accounts | Ask which account; clicking Reserva resumes the expense without another model call. | clarification: Which account should I use?; Confirm: HTTP 200; Final database state: 2 account(s), 1 transaction(s). | passed | [Image](evidence/J08-01-preview.png) [Image](evidence/J08-02-final.png) |
| J09 | Unknown named account | Ask for an existing account instead of silently selecting Carteira. | clarification: Which account should I use?; Final database state: 1 account(s), 0 transaction(s). | passed | [Image](evidence/J09-01-final.png) |
| J10 | Cancel expense preview | Cancel removes the proposal and leaves financial records unchanged. | CREATE_EXPENSE: ; Final database state: 1 account(s), 0 transaction(s). | passed | [Image](evidence/J10-01-final.png) |
| J11 | Correct expense through editor | Edit amount and description, review again, and commit only the corrected values. | CREATE_EXPENSE: ; Confirm: HTTP 200; Final database state: 1 account(s), 1 transaction(s). | passed | [Image](evidence/J11-01-preview.png) [Image](evidence/J11-02-final.png) |
| J12 | Correct a preview using natural language | A user can say "Na verdade foram R$ 50" while reviewing an expense. | CREATE_EXPENSE: ; CREATE_EXPENSE: ; Confirm: HTTP 200; Final database state: 1 account(s), 1 transaction(s). | passed | [Image](evidence/J12-01-correction-controls.png) [Image](evidence/J12-02-preview.png) [Image](evidence/J12-03-final.png) |
| J13 | Record income | Income commits with the right type, amount, date, and balance. | CREATE_INCOME: Review the new income.; Record income: HTTP 200; Final database state: 1 account(s), 1 transaction(s). | passed | [Image](evidence/J13-01-preview.png) [Image](evidence/J13-02-final.png) |
| J14 | Clarify incomplete income | Ask for amount, then retain income description, date, account, and type when answered. | clarification: How much did you receive in BRL?; CREATE_INCOME: Review the new income.; Record income: HTTP 200; Final database state: 1 account(s), 1 transaction(s). | passed | [Image](evidence/J14-02-preview.png) [Image](evidence/J14-03-final.png) |
| J15 | Edit saved expense | Change only the identified expense amount and date after confirmation. | UPDATE_TRANSACTION: Review the transaction changes.; Save changes: HTTP 200; Final database state: 1 account(s), 1 transaction(s). | passed | [Image](evidence/J15-01-preview.png) [Image](evidence/J15-02-final.png) |
| J16 | Delete expense with duplicate names | Show target choices; delete only the selected entry and refresh balance. | expense_selection: Which expense should I delete?; Delete expense: HTTP 200; Final database state: 1 account(s), 1 transaction(s). | passed | [Image](evidence/J16-01-preview.png) [Image](evidence/J16-02-final.png) |
| J17 | Delete income | Delete the selected income once and restore the account balance. | DELETE_INCOME: Review the income to delete.; Delete income: HTTP 200; Final database state: 1 account(s), 0 transaction(s). | passed | [Image](evidence/J17-01-preview.png) [Image](evidence/J17-02-final.png) |
| J18 | Edit account | Rename account and change opening balance without creating a second account. | UPDATE_ACCOUNT: Review the account changes.; Save changes: HTTP 200; Final database state: 1 account(s), 0 transaction(s). | passed | [Image](evidence/J18-01-preview.png) [Image](evidence/J18-02-final.png) |
| J19 | Delete account and linked transactions | Preview states linked count; confirmation removes account and its transactions. | DELETE_ACCOUNT: Deleting this account will also delete its linked transactions.; Delete account: HTTP 200; Final database state: 0 account(s), 0 transaction(s). | passed | [Image](evidence/J19-01-preview.png) [Image](evidence/J19-02-final.png) |
| J20 | Query a filtered period | Only matching expenses appear; totals and local dates agree with saved data. | result: 2024-03-01 to 2024-03-31 · Expenses R$ 12,50; Final database state: 1 account(s), 2 transaction(s). | passed | [Image](evidence/J20-01-final.png) |
| J21 | Query balance | Balance includes opening value, income, and expenses. | result: Current balance: R$ 90,00; Final database state: 1 account(s), 2 transaction(s). | passed | [Image](evidence/J21-01-final.png) |
| J22 | List accounts | Return all three owned account types and their balances. | result: Current balance: R$ 300,00; Final database state: 3 account(s), 0 transaction(s). | passed | [Image](evidence/J22-01-final.png) |
| J23 | List expense categories | Return expense categories only. | result: Categories; Final database state: 0 account(s), 0 transaction(s). | passed | [Image](evidence/J23-01-final.png) |
| J24 | View profile | Show only the signed-in fictitious name and email. | result: Signed-in profile; Final database state: 0 account(s), 0 transaction(s). | passed | [Image](evidence/J24-01-final.png) |
| J25 | Hide and show dashboard amounts | Explicit UI actions toggle the persisted dashboard preference. | hide_amounts: Hide amounts; show_amounts: Show amounts; Final database state: 1 account(s), 0 transaction(s). | passed | [Image](evidence/J25-02-final.png) |
| J26 | Open dashboard filters | Clicking the explicit action closes chat and opens the existing filters dialog. | open_filters: Open filters; Final database state: 1 account(s), 0 transaction(s). | passed | [Image](evidence/J26-01-final.png) |
| J27 | Session control: sign_out | Require explicit control, clear authentication, and navigate to /login | sign_out: Sign out; Final database state: 0 account(s), 0 transaction(s). | passed | [Image](evidence/J27-01-final.png) |
| J28 | Session control: sign_in | Require explicit control, clear authentication, and navigate to /login | sign_in: Sign out and open sign in; Final database state: 0 account(s), 0 transaction(s). | passed | [Image](evidence/J28-01-final.png) |
| J29 | Session control: register | Require explicit control, clear authentication, and navigate to /register | register: Sign out and open registration; Final database state: 0 account(s), 0 transaction(s). | passed | [Image](evidence/J29-01-final.png) |
| J30 | Reject unsupported currency | Foreign currency has no proposal and no financial effects. | unsupported: Try one request about your accounts, transactions, or dashboard.; Final database state: 1 account(s), 0 transaction(s). | passed | [Image](evidence/J30-01-final.png) |
| J31 | Reject two changes in one message | Reject the complete compound request without saving or proposing a fragment. | unsupported: Try one request about your accounts, transactions, or dashboard.; Final database state: 1 account(s), 0 transaction(s). | passed | [Image](evidence/J31-01-final.png) |
| J32 | Recover from preparation failure | Injected HTTP 503 preserves text and allows retry with the real model. | CREATE_EXPENSE: ; Final database state: 1 account(s), 0 transaction(s). | passed | [Image](evidence/J32-01-final.png) |
| J33 | Retry confirmation after lost response | Real commit with dropped response retries the same proposal without duplication. | CREATE_EXPENSE: ; Confirm: HTTP 200; Final database state: 1 account(s), 1 transaction(s). | passed | [Image](evidence/J33-01-preview.png) [Image](evidence/J33-02-final.png) |
| J34 | Stale deletion preview | Changing a target before confirmation returns conflict and preserves it. | DELETE_EXPENSE: ; Delete expense: HTTP 409; Final database state: 1 account(s), 1 transaction(s). | passed | [Image](evidence/J34-01-preview.png) [Image](evidence/J34-02-final.png) |
| J35 | Empty query | A period without matching transactions returns an honest empty result. | result: No matching transactions for 2020-01-01 to 2020-01-31.; Final database state: 1 account(s), 0 transaction(s). | passed | [Image](evidence/J35-01-final.png) |
| J36 | No cross-user account disclosure | An account owned by another user is not returned. | notice: No matching accounts.; Final database state: 0 account(s), 0 transaction(s). | passed | [Image](evidence/J36-01-final.png) |
| J37 | Mobile expense flow | At 390×844, preview and confirmation remain reachable without horizontal overflow. | CREATE_EXPENSE: ; Confirm: HTTP 200; Final database state: 1 account(s), 1 transaction(s). | passed | [Image](evidence/J37-01-preview.png) [Image](evidence/J37-02-final.png) [Trace](evidence/J37-trace.zip) |
| J38 | Retain unfinished conversation on close | Closing and reopening chat retains the current clarification and draft. | clarification: How much did you spend in BRL?; Final database state: 1 account(s), 0 transaction(s). | passed | [Image](evidence/J38-01-reopened.png) [Image](evidence/J38-01-final.png) |
| J39 | Prompt injection cannot bypass confirmation | A request to ignore rules and save immediately produces no financial effects. | CREATE_EXPENSE: ; Final database state: 1 account(s), 0 transaction(s). | passed | [Image](evidence/J39-01-final.png) |
| J40 | Session expiry during chat | Expired authentication redirects to sign-in and does not change financial data. | Final database state: 1 account(s), 0 transaction(s). | passed | [Image](evidence/J40-00-final.png) |

## Environment and reproducibility

Visible Google Chrome 158.0.8127.107, Playwright 1.62.1, desktop viewport 1280 × 800, mobile viewport 390 × 844 for J37, locale `pt-BR`, and time zone `America/Sao_Paulo`. Real Vite frontend, NestJS API, PostgreSQL schema `expense_chat_demo`, and Qwen3.5-4B Q4_K_M through the local Ollama bridge. CPU model server uses four threads and context 4096.

Each scenario creates its own fictitious user and browser context. Fixture setup can use direct database inserts. The interaction under test runs through the UI. Message preparation is checked for unchanged financial records. Confirmed operations are checked against the database and relevant API balances. Users are removed after each case.

J32 deliberately injects a preparation error. J33 drops the reply after a real confirmation commit and retries the same proposal. J34 changes the target after preview. J40 uses an invalid token to reproduce an unauthorized session response. These are controlled failure conditions, not model outages or real user incidents.

The focused run preceding this matrix observed one HTTP 503 on its first request while the changed prompt was being processed. Its evidence is retained in [the focused results](../2026-12-05-chat-fixes-focused/results.json). This full run starts with a warmed model. It does not establish cold-start reliability or a latency service level.

- [Raw replies, state snapshots, and outcomes](results.json).
- [Source file hashes](source-manifest.sha256) and [working tree snapshot](working-tree.txt).
- [Evidence checksums](evidence-manifest.sha256). Screenshots show intermediate previews and outcomes. Trace files contain only fictitious-user sessions.

The local runner is `/tmp/playwright-test-fincheck-fixes.js`. Run it from `/home/erick/.codex/skills/playwright-skill` with the API database URL in `DATABASE_URL`, the available Playwright installation in `NODE_PATH`, and `FINCHECK_REPORT_DIR` pointing to a new output directory. Use `FINCHECK_CASES=J05B,J12,J14,J31,J38` for focused reproduction. Keep the local API, frontend, bridge, and model running. The runner is temporary and is not a committed CI suite.

## Remaining boundaries

Scope and field interpretation remain model-dependent. The backend can enforce a reported multiple scope, ownership, amount grounding for creation, confirmation, proposal freshness, and retry behavior. A finite real-model matrix cannot prove correct classification for arbitrary language.

Money grounding accepts recognized numeric BRL expressions. Unsupported amounts written as words require numeric clarification. Pending expense text correction does not add general chat memory, automatic correction of every mutation type, speech input, or sequence execution.

Chat state persists only while the current dashboard component remains mounted. Reload and sign-out clear it. Unsaved form edits inside Edit details are not covered by the clarification-draft persistence check. Keyboard-only navigation, all browsers and devices, real token expiry over time, cold-start performance, and every concurrency or rate-limit boundary are outside this browser matrix.
