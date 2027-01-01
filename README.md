# Fincheck

Fincheck is a personal finance tracker for bank accounts, income, and expenses. It includes a React dashboard and a NestJS API backed by PostgreSQL.

## Demo: manage accounts and transactions

This Chrome run used the local API and PostgreSQL with fictitious data. The dashboard started with **R$ 600,00** across a checking account and a cash account. A freelance payment and three expenses brought the total to **R$ 1.660,00**. The November list shows three entries because the transit pass was dated in October.

![Fincheck showing two accounts, one receipt, two November expenses, and a total balance of R$ 1.660,00](docs/assets/expense-dashboard.png)

| Workflow | Observed result |
| --- | --- |
| Register, sign out, and sign in | The account and its remaining transactions were still present after signing back in and reloading. |
| Create and rename accounts | Created **Demo Checking** and **Demo Wallet**. Renaming the wallet to **Daily Cash** preserved its **R$ 100,00** opening balance and **R$ 75,50** current balance. |
| Add income and expenses | Recorded a **R$ 1.200,00** receipt and categorized expenses. The new expense form returned to today's date after a backdated entry. |
| Filter transactions | **Receipts** showed only the payment. **Expenses** with **Demo Wallet** selected showed only the metro ticket. Switching months showed the October pass, and selecting 2025 showed an empty list. |
| Edit and delete records | Changing **Weekly groceries** from **R$ 85,50** to **R$ 90,00** reduced the total to **R$ 1.655,50**. Deleting the metro ticket restored **R$ 24,50**. Deleting the cash account also removed its remaining parking expense from the list. |
| Hide and reveal amounts | The eye control hid the amounts and remembered that preference after a reload. |

<details>
<summary>Filter expenses by account and date</summary>

![Filters dialog with Demo Wallet selected and the year set to 2026](docs/assets/transaction-filters.png)

![November expenses filtered to Demo Wallet, showing only the R$ 24,50 metro ticket](docs/assets/filtered-expenses.png)

</details>

<details>
<summary>Edit an expense and delete a sample account</summary>

![Edit Expense dialog with Weekly groceries changed to R$ 90,00](docs/assets/edit-expense.png)

![Confirmation dialog warning that deleting an account also deletes its related records](docs/assets/delete-account.png)

![Dashboard after signing back in, showing one account, the retained transactions, and a total of R$ 1.580,00](docs/assets/dashboard-after-deletion.png)

</details>

## Fincheck chat

Fincheck chat is an independent extension developed after the `v1.0.0-jstack-course` baseline. Open the floating **+** menu in the dashboard and select **Fincheck chat**. Ask about balances, accounts, categories, or transactions in English or Portuguese. You can also add, edit, or delete one account or transaction per request. Review each change before confirming. If several records match, choose which one to review.

Select a model that supports structured output in `api/.env`.

| Variable | Local runtime | Hosted API |
| --- | --- | --- |
| `EXPENSE_CHAT_LLM_PROVIDER` | `ollama` | `gemini` |
| `EXPENSE_CHAT_LLM_MODEL` | Model installed on your Ollama server | Gemini model ID |
| `EXPENSE_CHAT_OLLAMA_URL` | Optional. Defaults to `http://127.0.0.1:11434`. | |
| `EXPENSE_CHAT_GEMINI_API_KEY` | | Gemini API key, kept on the API server |

Apply the Prisma migrations to your development database before starting the API. A local Ollama outage returns a retryable error and keeps the request local. With the Gemini adapter, the API sends the message and relevant pending draft fields to Gemini for interpretation. PostgreSQL remains responsible for the confirmed expense.

### Optional Brazilian Portuguese dictation

To enable reviewable speech-to-text in the chat composer, configure a self-hosted transcription runtime in `api/.env` alongside GStreamer (`gst-launch-1.0`) or `ffmpeg` on the API host:

| Variable | `whisper-cpp` HTTP server | `sherpa-onnx` WebSocket server |
| --- | --- | --- |
| `EXPENSE_CHAT_STT_PROVIDER` | `whisper-cpp` | `sherpa-onnx` |
| `EXPENSE_CHAT_STT_MODEL` | Loaded Whisper model name (for example `ggml-medium.bin`) | Loaded transducer model name (for example `orukeet-v0.1.0`) |
| `EXPENSE_CHAT_STT_URL` | Optional. Defaults to `http://127.0.0.1:51882`. | Optional. Defaults to `ws://127.0.0.1:6006`. |

Use **Start dictation** beside the composer input on HTTPS or `localhost` (`127.0.0.1`) in browsers that record WebM or MP4 audio (such as Chrome on desktop and Android or Safari on iPhone). Each clip is limited to 30 seconds and 5 MiB, decoded and wiped in memory without saving recordings or logging audio or transcripts, and inserted into the composer for review before sending. Any proposed financial change still requires explicit confirmation. See the [dictation specification](.specs/features/chat-dictation/plan.md) and [pilot benchmark](.specs/features/chat-dictation/pilot.md) for local latency measurements and remaining human-voice device checks.

### Conversation and confirmation

| Request or interaction | Behavior |
| --- | --- |
| "Paguei R$ 30 hoje na Carteira." | Ask what was paid for. An account name cannot silently fill a missing expense description. A model-suggested account absent from the message cannot select an account or narrow a query; the chat keeps the current draft account or asks the user to choose when several are available. If the model reuses an account name or a category-only hint as the description, ask for clarification before preparing the change. A stated purpose such as "gastei no mercado" remains valid even when it also names a category. An explicit description reply resolves that ambiguity. |
| "Registre um almoço de R$ 30 e um jantar de R$ 50." | Reject the compound request. The model must classify the complete request as `single` or `multiple`. The backend rejects `multiple` before preparing any operation. |
| "Mude o valor e a data do almoço." | Treat the requested fields as one transaction edit. Multiple changed fields do not imply multiple operations. |
| "Recebi por Freelance hoje na Carteira." followed by "R$ 88,35" | Retain the incomplete income draft, ask for the amount, and prepare the income after the answer. A focused clarification reply fills the requested field and preserves the other resolved fields; use the preview correction controls for additional changes. Switching between income and expense starts a new draft. |
| "Paguei o almoço hoje na Carteira." without an amount | Ask for the amount. A value supplied by the model must match a recognized numeric monetary expression in the current message before it can populate a new entry. The model cannot fill a missing amount from a prompt example. |
| "Na verdade foram R$ 50" while reviewing an expense | Interpret the correction against the pending expense, preserve unchanged fields, and show a fresh preview. The correction does not confirm or save the transaction. The **Edit details** form remains available. |
| Close and reopen the chat | Preserve the conversation, pending preview, and incomplete clarification draft in the current dashboard session. Reloading the page or signing out clears this in-memory state. A retained preview still expires and is rechecked on confirmation. |

The model remains an interpreter. It does not write financial records or confirm proposals. Its structured response includes a required `scope` (`single` or `multiple`) alongside the operation `kind`. A multiple-operation scope becomes `unsupported` before dispatch. Account edits also discard model-supplied type, color, name, or opening-balance values that are not supported by the message, preserving the current values instead of applying invented defaults. An absent or invalid scope is an interpretation error. Scope classification still depends on model interpretation, so compound-request refusal also needs real-model regression checks.

Text correction currently applies to a pending expense creation. The chat does not retain general conversational memory or execute multi-action plans. Streaming voice, bulk mutations, and automatic rollback of sequences remain outside this feature.

Amount grounding recognizes numeric BRL expressions such as `R$ 45,90`, `50 reais`, `gastei 30`, bounded spoken and transcribed Portuguese forms (`45 reais e 90 centavos`, `59 centavos`, `dois mil reais`, `nove e cinquenta`), and a bare numeric or spoken answer when the chat asks for the amount. It handles Brazilian and English thousands and decimal separators. When no amount has been resolved and the wording does not provide a recognized amount, the chat asks for clarification. Dates and account numbers alone do not establish an amount. This check applies to expense and income creation drafts.

### Browser validation and findings

The [initial browser validation report](docs/validation/2026-12-05-chat/report.md) preserves the original evidence. Playwright controlled a visible Chrome browser against the real frontend, API, PostgreSQL, and local Qwen3.5-4B model. The run used isolated fictitious users and checked previews, confirmed database changes, balances, and dashboard refreshes.

The initial matrix contains **41 cases: 35 passed, three expectations diverged, and three interaction gaps were reproduced**. Two divergences were confirmed problems: a lunch-and-dinner request produced only a lunch preview, and a request without a description reused the account name as the expense description. The third involved ambiguous wording where "alimentação" could describe either the category or the purpose. No expense was saved in those failing cases because the previews were not confirmed.

The fixes add explicit request-scope validation, grounded amounts and account changes, description clarification, incremental income drafts, text corrections for expense previews, and preservation of unfinished chat state. The [post-fix validation report](docs/validation/2026-12-05-chat-fixes/report.md) records the follow-up results and their limits. The baseline report remains unchanged so that the original findings are reviewable.

After the corrections, **91 API tests, 20 frontend tests, and all 41 real-model browser journeys passed**. Both production builds and the scoped lint checks passed. The browser matrix used a warmed local model. A focused run observed a retryable HTTP 503 during prompt warmup, so these results do not establish cold-start reliability or a latency guarantee.

The [action combination inventory](docs/chat-action-combinations.md) maps all 361 ordered pairs of the 19 current actions. It is a proposal for future sequence behavior, not a claim that those combinations execute today.

Use three complementary checks for this feature:

- API integration tests inject controlled interpretation results and verify real database effects, ownership, proposal expiry, rollback, and retries.
- Frontend tests simulate HTTP responses and verify clarification, preview correction, cancellation, recovery, and preserved drafts.
- Browser journeys with the real model verify that natural-language requests produce the expected interaction and financial effects. Assertions compare operations, values, dates, accounts, and state changes rather than exact generated wording.

Recorded browser runs cover their listed scenarios. They do not establish 100% correctness, accuracy across arbitrary phrasing, or support for every device and browser. See each report for screenshots, traces, model configuration, reproduction steps, and untested cases.

## Identity, security, and account lifecycle

Beyond expense tracking, Fincheck implements a complete, production-oriented authentication and account-lifecycle domain designed for user security, data portability, and multi-provider flexibility:

- **Social OAuth 2.0 (PKCE `S256`), Passwordless Email OTP, and RBAC** ([ADR-0001](docs/adr/0001-in-house-oauth-pkce-otp-rbac.md), [spec](.specs/features/auth-social-otp-rbac/plan.md)):
  - Extensible `OAuthProviderRegistry` supporting **Google** and **Microsoft** (tenant `common`, covering both Entra ID and personal accounts like `@live.com` / `@outlook.com`).
  - Short-lived HMAC-signed `state` JWTs, SHA-256 `S256` PKCE challenges, verified-email enforcement, 6-digit hashed Email OTP codes with `FOR UPDATE` concurrency locking, and role-based guards (`USER` / `ADMIN`).
- **Password recovery & session revocation**:
  - Recovery codes (6-digit SHA-256 hashed, 5-attempt lockout, rate-limited), password-reuse blocking, and global session invalidation on password reset via `tokenVersion` + `passwordChangedAt`.
- **Account deletion, 30-day read-only grace period, and JSON export** ([ADR-0002](docs/adr/0002-account-deletion-grace-period-readonly-and-export.md), [spec](.specs/features/account-deletion/plan.md)):
  - Data portability endpoint (`GET /users/me/export`) downloading `fincheck-export.json` without sensitive hashes.
  - Email-confirmed soft delete (`DELETE` + 6-digit code) revoking all prior sessions immediately (`401`) while allowing newly signed-in sessions within 30 days to inspect records and export data in **read-only mode** (`403 ACCOUNT_PENDING_DELETION` on writes), with email-verified reactivation (`POST /auth/reactivate`) and scheduled purge after 30 days.
- **Cross-email OAuth linking, initial password, and anti-lockout** ([ADR-0003](docs/adr/0003-oauth-account-linking-and-anti-lockout.md), [spec](.specs/features/oauth-account-linking/plan.md)):
  - Authenticated **Connected accounts** modal allowing users to link Google and Microsoft profiles even across different email addresses (`/oauth/callback/:provider/link`), rejecting cross-user collisions with `409 Conflict`.
  - Transactional anti-lockout guard preventing disconnection of a user's sole login method until an 8+ character initial password (`POST /users/me/password`) or a second provider is configured.
- **Rotating refresh tokens, reuse detection, and strict CSP** ([ADR-0006](docs/adr/0006-refresh-token-rotation-and-csp.md), [spec](.specs/features/refresh-token-rotation-csp/plan.md)):
  - Short-lived `15m` in-memory access tokens paired with opaque SHA-256-hashed `HttpOnly; SameSite=Lax; Path=/auth` refresh cookies rotated under `SELECT … FOR UPDATE` with automatic family revocation + `tokenVersion` bump on reuse, CSRF header + `Origin` enforcement, cross-tab `BroadcastChannel` signout, and split API/Swagger + production SPA Content Security Policies.

See [docs/adr/README.md](docs/adr/README.md) for all Architecture Decision Records and [AGENTS.md](AGENTS.md) for engineering invariants.

## Product backlog

See the [action catalog](docs/action-catalog.md) for what Fincheck supports today and which actions the chat can handle. The [Fincheck backlog](docs/backlog.md) tracks incremental UI refinements, and the [portfolio roadmap](docs/roadmap.md) tracks the upcoming security hardening, analytics, statement import, AI evals, observability, and AWS IaC waves.

## API tests

Set `TEST_DATABASE_URL` to a disposable PostgreSQL database URL with `?schema=expense_chat_test`. The Vitest integration suites use the real NestJS application and PostgreSQL. They create isolated test users and remove their data after each test. The expense chat suite also installs a temporary database constraint to verify rollback.

```bash
cd api
DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
npm test
```

## Frontend tests

From the repository root, run the frontend regression suite after installing its dependencies.

```bash
npm --prefix frontend test
npm --prefix frontend run test:watch
```

Vitest and React Testing Library exercise the actual router, dashboard, and HTTP client in jsdom. Tests simulate API responses at the HTTP boundary, so they run without NestJS, PostgreSQL, or a model. The suite covers expense chat, protected routes, transaction filtering, manual deletion, and amount conversion. The API has its own Vitest configuration and runs against PostgreSQL.

## End-to-end Playwright suite and CI gates

A Playwright Chromium suite ([auth-lifecycle.spec.ts](frontend/e2e/auth-lifecycle.spec.ts) and [csp-preview.spec.ts](frontend/e2e/csp-preview.spec.ts)) exercises the full auth, OAuth linking, refresh rotation, reuse detection, account deletion lifecycle (`T1–T18`), and production CSP verification against the real NestJS API, PostgreSQL, and Vite frontend:

```bash
npm --prefix frontend run test:e2e          # Fast CI/local run (video only on failure)
npm --prefix frontend run test:e2e:record   # Slow-motion (~450ms) video recording for PR demos
```

Pull requests targeting `main` run three validation gates in [pr-gates.yml](.github/workflows/pr-gates.yml): API (`tsc` + Vitest + offline Copilot AI Evals `npm --prefix api run eval:chat` + `nest build`), Frontend (Vitest + `tsc && vite build`), and fast Playwright E2E (recording `.webm` artifacts only on failure to keep CI runs fast and lean).

### Proactive AI Copilot, SSE Streaming & Offline AI Evals

Fincheck Chat persists privacy-minimized structured turn summaries (`chat_sessions` / `chat_messages`), surfaces deterministic proactive spending insights from `AnalyticsService` (`budget`, `spike`, `unbudgeted`), streams progress over authenticated `fetch()` SSE (`POST /transaction-chat/stream` with in-memory `Authorization: Bearer`), and gates PRs with an offline golden dataset evaluation suite ([ADR-0012](docs/adr/0012-proactive-ai-copilot-sse-and-evals.md)):

```bash
TEST_DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' \
DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' \
npm --prefix api run eval:chat
```

The runner writes `api/artifacts/chat-evals/scorecard.json` and `api/artifacts/chat-evals/scorecard.md` (exact accuracy, safety counters, and local nearest-rank p95 latency). These offline metrics verify deterministic pipeline safety and grounding, not live LLM provider accuracy or production latency SLOs.

## Prerequisites

- Node.js 24 and npm (the demo used Node.js 24.11.0).
- A local PostgreSQL database. The demo used a standalone PostgreSQL instance. The command below shows the Docker setup.

## Environment variables

| File | Variable | Purpose |
| --- | --- | --- |
| `api/.env` | `DATABASE_URL` | PostgreSQL connection URL for Prisma. |
| `api/.env` | `JWT_SECRET` | Local signing secret. Replace the example placeholder with a generated value. |
| `api/.env` | `OAUTH_GOOGLE_CLIENT_ID`, `OAUTH_GOOGLE_CLIENT_SECRET` | Optional Google OAuth 2.0 Web client credentials. |
| `api/.env` | `OAUTH_MICROSOFT_CLIENT_ID`, `OAUTH_MICROSOFT_CLIENT_SECRET`, `OAUTH_MICROSOFT_TENANT`, `OAUTH_MICROSOFT_ALLOWED_TENANT_IDS` | Optional Microsoft OAuth credentials. `OAUTH_MICROSOFT_TENANT` defaults to `consumers`; `common` / `organizations` require `OAUTH_MICROSOFT_ALLOWED_TENANT_IDS` (comma-separated Entra tenant GUIDs) or the provider is disabled. Configure `xms_edov` and `email` as optional ID-token claims in the app registration. |
| `frontend/.env` | `VITE_API_URL` | API base URL, `http://localhost:5000` for this setup. |

## Run locally

From the repository root, start PostgreSQL with a persistent Docker volume (`fincheck_pgdata`):

```bash
docker compose up -d
```

Optionally seed realistic checking, cash, and investment accounts/transactions idempotently for any active user:

```bash
npm --prefix api run seed:demo -- <user-email>
```

In the API terminal, copy the example and replace the signing secret in the copy. If you use another database, update `DATABASE_URL` to match.

```bash
cd api
cp .env.example .env
node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))'
# Set JWT_SECRET in .env to the generated value.
npm ci
npx --no-install prisma migrate deploy
npx --no-install prisma generate
npm run start:dev
```

In a second terminal, from the repository root:

```bash
cd frontend
cp .env.example .env
npm ci
npm run dev -- --host 127.0.0.1
```

To use the same production preview as the screenshots, run `npm run build` and then `npm run preview -- --host 127.0.0.1 --port 3001` from `frontend`.

## Reproduce the demo

1. Open [the sign-up page](http://127.0.0.1:3000/register), or use port 3001 for the production preview. Register a sample user, such as `demo@example.test`.
2. Select **Register a new account**. Create **Demo Checking** as a **Checking account** with an opening balance of **R$ 500,00**. Use **+ → New Account** to create **Demo Wallet** as **Cash** with **R$ 100,00**. Pick a different color for each account.
3. Use **+ → New Income** to add income and **+ → New Expense** to add expenses. Enter the sample records below and check that the total reaches **R$ 1.660,00**. If values are blurred, click the eye next to **Total balance**.

| Transaction | Amount | Category | Account | Date |
| --- | --- | --- | --- | --- |
| Freelance payment | +R$ 1.200,00 | Freelance | Demo Checking | Today |
| Weekly groceries | −R$ 85,50 | Groceries | Demo Checking | Today |
| Metro ticket | −R$ 24,50 | Transport | Demo Wallet | Today |
| October transit pass | −R$ 30,00 | Transport | Demo Checking | The 10th of the previous month |

4. Switch **Transactions** to **Income**, then **Expenses**. Open the funnel menu, select **Demo Wallet**, and click **Apply filters**. The current month shows only **Metro ticket**. Clear the account filter by selecting the wallet again. Test a year with no records, then select the appropriate year and month to find the transit pass. Reset the view to **Transactions** in the current month before continuing.
5. Open **Weekly groceries**, change its amount to **R$ 90,00**, and save. Click **Demo Wallet**, rename it **Daily Cash**, and save without changing its **Opening balance**.
6. Open **Metro ticket**, click the trash icon, and confirm. Add a **R$ 10,00** **Parking sample** expense to **Daily Cash** with today's date. Then open the **Daily Cash** account and use its trash icon to delete the sample account. Confirm that both the account and parking expense disappear and the total is **R$ 1.580,00**.
7. Hide the amounts, reload, and check that they are still hidden. Reveal them, choose **Sign out** in the profile menu, and sign back in. **Demo Checking**, **Freelance payment**, and the edited **Weekly groceries** remain on the dashboard.

## Attribution

Built during the [JStack](https://jstack.com.br/) course.
