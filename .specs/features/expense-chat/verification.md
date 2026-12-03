# Expense chat verification

**Verdict**: PASS
**Profile**: light
**Diff range**: 42da9f166ab5178bd9300d0c6081696ee61a2b3e..ef088d671f15054ad5ff273ac1a1fb30b1918acf
**Round**: 2 - full
**Verifier**: independent sub-agent (author != verifier)

## Runs

- The API run used the real NestJS app, disposable PostgreSQL schema `expense_chat_test`, and simulated provider responses. All 17 named Jest tests listed below ran and passed. The confirmation failure test emitted its expected error log.
- The dashboard run used Chrome at 390 × 844 with time zone `America/Sao_Paulo`, the local frontend and API, disposable PostgreSQL, and an Ollama-compatible fixture on port 51434. All 11 scenario IDs passed. The local fixture produced an unanswered request and an invalid response. Playwright also simulated HTTP 500 and a dropped response after a real commit. Browser evidence paths refer to temporary local scripts.

```sh
TEST_DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' npm --prefix api test -- --runInBand --runTestsByPath src/modules/transaction-chat/expense-chat.spec.ts
NODE_PATH=/tmp/fincheck-postgres.YApPvs/node_modules node /home/erick/.codex/skills/playwright-skill/run.js /tmp/playwright-test-fincheck-expense-chat.cjs
```

## Checks

| Check | Claim | Proof run | Evidence | Result |
| --- | --- | --- | --- | --- |
| C1 | Empty composer and sample request | Dashboard | `/tmp/playwright-test-fincheck-expense-chat.cjs:46` waits for the sample. Line 47 asserts `assert.equal(await composer.inputValue(), '')`. | PASS |
| C2 | Pending state disables the matching submit control | Dashboard | `/tmp/playwright-test-fincheck-expense-chat.cjs:54` and `:102` wait for the interpretation and confirmation status text. Lines 55 and 103 assert `assert.equal(await dialog.getByRole('button', { name: 'Enviar' }).isDisabled(), true)` and `assert.equal(await confirm.isDisabled(), true)`. | PASS |
| C3 | Missing or ambiguous account prompts clarification | Dashboard | `/tmp/playwright-test-fincheck-expense-chat.cjs:57` waits for the missing-account prompt. Lines 58 and 81 assert zero Confirm controls, and line 80 asserts `assert.equal(await dialog.getByRole('button', { name: 'Carteira', exact: true }).count(), 2)` in the ambiguous case. | PASS |
| C4 | Preview shows all five fields | Dashboard | `/tmp/playwright-test-fincheck-expense-chat.cjs:63` asserts `assert.deepEqual(await dialog.locator('dd').allTextContents(), …)` with the description, R$ 45,90, São Paulo calendar date, account, and category. | PASS |
| C5 | Preparation leaves count and balance unchanged | API · prepare leaves financial records unchanged | `api/src/modules/transaction-chat/expense-chat.spec.ts:111` asserts `expect(await transactions()).toHaveLength(0)`. Line 113 asserts `expect(response.body[0].currentBalance).toBe(100)`. | PASS |
| C6 | Confirmation returns 200 and creates one proposed expense | API · confirm creates one proposed expense | `api/src/modules/transaction-chat/expense-chat.spec.ts:117` asserts `await confirm(await proposalId()).expect(200)`. Lines 120–126 use `expect(await transactions()).toEqual([expect.objectContaining(…)])` with the returned ID, owner, account, category, name, `value: 45.90`, `type: 'OUTCOME'`, and proposed UTC date. | PASS |
| C7 | The current-month list and balance show the committed expense | Dashboard | `/tmp/playwright-test-fincheck-expense-chat.cjs:113` waits for the expense label. Line 115 asserts `assert.deepEqual(balances, [100, 54.1])` from the accounts API, and line 116 waits for the visible R$ 54,10. | PASS |
| C8 | Provider timeout and invalid output offer retry without a confirmation card | Dashboard | `/tmp/fincheck-postgres.YApPvs/ollama-fixture.cjs:8` leaves the timeout request unanswered, exercising the adapter deadline at `api/src/modules/transaction-chat/expense-model.provider.ts:9`. The fixture returns invalid JSON content at line 13. For each input, `/tmp/playwright-test-fincheck-expense-chat.cjs:124` waits for the retry alert and lines 125–126 assert `assert.equal(await confirm.count(), 0)` and `assert.equal(await composer.inputValue(), example)`. | PASS |
| C9 | Edit request explains the supported action without a card | Dashboard | `/tmp/playwright-test-fincheck-expense-chat.cjs:120` waits for `Posso registrar uma despesa por vez.` and line 121 asserts `assert.equal(await confirm.count(), 0)`. | PASS |
| C14 | Changed or removed account or category causes 409 without mutation | API · confirm rejects stale previews | `api/src/modules/transaction-chat/expense-chat.spec.ts:138` asserts `await confirm(id).expect(409)` after each rename. Lines 146 and 153 assert 409 after each removal. Lines 139 and 154 assert `expect(await transactions()).toHaveLength(0)`. | PASS |
| C15 | Cancel dismisses the card and clears the draft | Dashboard | `/tmp/playwright-test-fincheck-expense-chat.cjs:71` asserts `assert.equal(await dialog.locator('dl').count(), 0)`, and line 78 asserts `assert.equal((await afterCancel).postDataJSON().draft, undefined)` on the next request. | PASS |
| C16 | Both routes require a valid session | API · chat requires authentication | `api/src/modules/transaction-chat/expense-chat.spec.ts:158` and `:159` assert `.expect(401)` on the unauthenticated messages and confirmation POSTs. | PASS |
| C17 | HTTP 401 leads to existing sign-in | Dashboard | `/tmp/playwright-test-fincheck-expense-chat.cjs:138` asserts `assert.equal((await expiredSession).status(), 401)`, and line 141 waits for `page.getByRole('heading', { name: 'Entre em sua conta' })`. | PASS |
| C18 | A foreign proposal returns 404 without writes | API · confirm hides foreign proposals | `api/src/modules/transaction-chat/expense-chat.spec.ts:163` asserts `await confirm(await proposalId(), otherToken).expect(404)`. Lines 164–165 assert zero transactions for both users. | PASS |
| C19 | Candidate results exclude another user's matching accounts and categories | API · chat only resolves records owned by the signed in user | `api/src/modules/transaction-chat/expense-chat.spec.ts:177` and `:183` assert `toMatchObject` with exact one-element `options` arrays for the owned Carteira and Alimentação IDs when the requests supply foreign IDs. Line 186 asserts zero proposals. | PASS |
| C20 | Concurrent confirmations and a retry commit once | API · confirm commits once and replays the receipt | `api/src/modules/transaction-chat/expense-chat.spec.ts:191` and `:192` assert 200 for both concurrent requests and the retry. Lines 194–196 assert `expect(second.body).toEqual(first.body)`, `expect(retry.body).toEqual(first.body)`, and `expect(await transactions()).toHaveLength(1)`. | PASS |
| C21 | Retained expired proposal returns 409 without mutation | API · confirm rejects expired proposals | `api/src/modules/transaction-chat/expense-chat.spec.ts:202` asserts `await confirm(id).expect(409)`. Line 203 asserts `expect(await transactions()).toHaveLength(0)`. | PASS |
| C22 | The request after the per-user interpretation limit returns 429 | API · messages applies a per user limit | `api/src/modules/transaction-chat/expense-chat.spec.ts:207` loops over ten successful requests. Line 210 asserts `await prepare().expect(429)`, and line 211 asserts 200 for a second user. | PASS |
| C23 | The dashboard tells a rate-limited user to retry later | Dashboard | `/tmp/playwright-test-fincheck-expense-chat.cjs:133` waits for the alert `Limite de mensagens atingido. Tente de novo em instantes.`. | PASS |
| C24 | Failure to store the receipt rolls back both changes | API · confirm rolls back mutation and receipt | `api/src/modules/transaction-chat/expense-chat.spec.ts:217` installs the receipt-write fault. Lines 221–224 assert `await confirm(id).expect(500)`, `expect(await transactions()).toHaveLength(0)`, and `expect(proposal.transactionId).toBeNull()`. | PASS |
| C25 | Confirmation retries keep the same proposal ID | Dashboard | `/tmp/playwright-test-fincheck-expense-chat.cjs:85` records request URLs while injecting 500 and then dropping a committed 200. Lines 110–111 assert `assert.equal(confirmationUrls.length, 3)` and `assert.equal(new Set(confirmationUrls).size, 1)`. | PASS |
| C26 | Local inference uses its configured URL without hosted credentials | API · messages routes local inference to its configured endpoint | `api/src/modules/transaction-chat/expense-chat.spec.ts:244` asserts `expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(['http://127.0.0.1:51434/api/chat'])` with a nondefault URL. Line 245 asserts `expect(new Headers(fetchMock.mock.calls[0][1].headers).has('x-goog-api-key')).toBe(false)`. | PASS |
| C27 | Switching adapters preserves successful message and confirmation contracts | API · chat contract is shared across provider adapters | `api/src/modules/transaction-chat/expense-chat.spec.ts:262` runs each case for Ollama and Gemini. Lines 265, 273, 276, and 284 assert `.toEqual(…)` with complete proposal, receipt, clarification, and unsupported bodies. Lines 264, 272, 275, and 283 assert HTTP 200 for each case. | PASS |
| C28 | Unavailable local endpoint returns 503 without hosted calls | API · messages does not fall back to hosted inference | `api/src/modules/transaction-chat/expense-chat.spec.ts:299` and `:300` assert `await prepare().expect(503)` for connection refusal and timeout. Lines 301–304 compare the complete outbound URL array to two local requests. | PASS |
| C29 | Missing message data returns 400 | API · messages rejects an invalid payload | `api/src/modules/transaction-chat/expense-chat.spec.ts:309` posts only a time zone and asserts `.expect(400)`. | PASS |
| C30 | Malformed proposal ID returns 400 | API · confirm rejects a malformed proposal id | `api/src/modules/transaction-chat/expense-chat.spec.ts:315` asserts `await confirm('not-a-uuid').expect(400)`. | PASS |
| C31 | Unknown, well-formed proposal ID returns 404 | API · confirm returns not found for an unknown proposal | `api/src/modules/transaction-chat/expense-chat.spec.ts:319` asserts `await confirm(randomUUID()).expect(404)`. | PASS |
| C32 | Configured cleanup removes expired proposals and receipts | API · proposal cleanup retains only current records | `api/src/modules/transaction-chat/expense-chat.spec.ts:336` advances the scheduler by 60 seconds and line 337 asserts `expect(cleanup).toHaveBeenCalledTimes(1)`. Line 344 asserts `expect(retained.map(proposal => proposal.id).sort()).toEqual([current, currentReceipt].sort())`. | PASS |

## Scope and limits

- The light profile covers the named proofs and their assertions. Coverage recomputation, binding-source comparison, and mutation testing fall under the stronger profiles. C24's write failure was part of its prescribed proof.
- The approved checks contain no explicit test policy or swept constraints marked `existing`.
- The browser run sampled one viewport and one time zone. Adapter tests used simulated model outputs. Real-model accuracy, latency, hosted cost, and model selection remain go-live evaluation items.
- The full feature diff passed `git -c core.whitespace=cr-at-eol diff --check` with the repository's CRLF convention.

## Gate

`python3 /home/erick/.codex/skills/tlc-spec-lean/scripts/validate_verification.py expense-chat` exited 0 with 0 errors and 0 warnings. All 28 checks have passing evidence.
