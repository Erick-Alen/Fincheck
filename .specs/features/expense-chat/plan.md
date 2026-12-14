# Expense chat

## Problem

Recording an expense in Fincheck requires filling out a form. Users want to describe an expense in everyday language and record it in their own Fincheck account.

The first release adds a text chat in the signed-in dashboard. It creates one expense per operation.

## Flow

1. The dashboard (exists) opens the chat from **Record via chat** in the floating **+** menu and sends a message such as “Gastei R$ 45,90 no almoço ontem” to the chat API (new). The API takes the user identity from the existing JWT guard and asks the model to extract a structured intent. Supported results are an expense draft or an unsupported request.
2. The chat API (new) validates the model output at runtime and resolves dates, accounts and categories against Fincheck data scoped to the signed-in user. The intent extractor uses the deployment's configured model through the provider adapter. The model receives the relevant chat text. The server handles database lookups and renders candidate data without sending search results, balances, or credentials to the model. The model derives a description from the stated purchase and may suggest a category from its purpose. When the message omits the account and the user has exactly one, the API uses it in the preview. When the user has no accounts, **Create an account** opens the shared account form inside the chat, then resumes the draft with the new account. When a required field still cannot be resolved, the dashboard asks for it and carries the structured draft into the next request. The API validates that draft again.
3. The chat API saves a short-lived, immutable proposal once it has a complete create payload. The dashboard shows the description, amount, date, account, and category, with **Confirm** and **Cancel**. Cancel dismisses the card and discards the local draft.
4. The confirm route accepts the proposal ID. Within one database transaction, it locks the user's proposal, checks expiry and current data, and applies the write using the transaction domain rules from `TransactionsService` (exists). The service and repository path must support the same database transaction. For creation, the server revalidates that the account and expense category still match the preview and belong to the current user. The same commit stores the outcome for retries.
5. Once the API returns a committed result, the dashboard reports the outcome and invalidates transaction and bank-account queries, as the existing transaction modals do. A transaction appears in the list when it matches the current filters.

## Impact

| Front | What changes |
| --- | --- |
| dashboard | Adds expense chat and refreshes the existing list and balances after a successful confirmation. |
| domain | Uses the existing `OUTCOME` transaction type. Creation requires the same six fields as the manual form, including a category even though older rows can have a null category. |
| stored data | Adds a proposal record with a final outcome for retries. Existing records require no backfill. |
| external data | The configured model processes free text, which may itself contain financial details. Model selection and acceptable data handling are reviewed before enabling the feature for real accounts. |

## Relations

```mermaid
erDiagram
    User ||--o{ ExpenseChatProposal : owns
    User ||--o{ Transaction : owns
```

A proposal belongs to one user. It stores a self-contained action preview and, once confirmed, a receipt scoped to that proposal.

## Surface

The routes use the existing authenticated API and its HTTP error envelope. Errors include an actionable reason such as expired proposal, changed account or category, or model unavailable.

| Route | In | Out | Status |
| --- | --- | --- | --- |
| `POST /transaction-chat/messages` | Message, browser time zone, and optional draft plus any prompted field or account or category selection | Clarification with draft and optional account creation action, proposal preview, or unsupported intent | 200 result, 400 invalid request, 401 unauthenticated, 429 rate limited, 503 model unavailable |
| `POST /transaction-chat/proposals/:proposalId/confirm` | Proposal ID | Committed outcome with action and transaction ID | 200 result, 400 malformed ID, 401 unauthenticated, 404 unknown or foreign proposal, 409 expired or stale proposal, 500 write failure |

## Landing

| One-way door | Literal shape | Alternative rejected |
| --- | --- | --- |
| Confirmation and retries | `ExpenseChatProposal` stores `id`, `userId`, `expiresAt`, an immutable `CREATE_EXPENSE` payload, and a nullable committed outcome. A proposal can produce one commit. | Direct model tool calls to create or delete would allow a mistaken interpretation to change balances as soon as it is generated. |
| Proposal storage | The `expense_chat_proposals` table keeps a typed create payload, owner, expiry, preview labels, and a nullable committed transaction ID and receipt expiration. The proposal and the receipt are the same row. | A per-request cache would lose confirmation state on restart. |
| Model provider boundary | The NestJS chat module injects an `ExpenseIntentExtractor`. One shared prompt and runtime schema define its domain contract. Provider adapters translate the request and return model output for shared validation. | Direct use of a provider SDK would couple the expense workflow to that provider's request and response formats. |

### Model configuration

- The backend selects exactly one adapter and model per deployment via `EXPENSE_CHAT_LLM_PROVIDER` and `EXPENSE_CHAT_LLM_MODEL`. The browser uses the same chat API in both modes.
- The first local adapter targets Ollama and reads a server-configured `EXPENSE_CHAT_OLLAMA_URL`. The hosted adapter targets Gemini and reads a provider-specific `EXPENSE_CHAT_GEMINI_API_KEY`. Hosted credentials stay server-side and are bound to their provider's endpoint. Local requests do not use hosted credentials.
- Adapter inputs carry the shared prompt and JSON Schema. The adapter translates the format to its provider's supported JSON Schema subset. Shared runtime validation checks the result before the chat module resolves any references. The backend can use a deterministic fake extractor for workflow tests.
- A timeout, unavailable backend, or invalid output follows the retry flow for the configured adapter. Switching from local processing to a hosted service requires a deployment configuration change.
- Compare the exact model and runtime combinations with the same fictitious Portuguese inputs. Record field accuracy, whether ambiguous requests result in clarification, invalid output rate, latency, and hosted cost. For local inference, record the test hardware and distinguish cold and warm requests.

## Criteria

### S1. Record an expense (P1)

**Acceptance Criteria**

1. WHEN the user opens a new chat THEN the dashboard SHALL show an empty composer with a sample expense request.
2. WHILE interpreting a message or confirming a proposal, the dashboard SHALL show the pending state and disable the corresponding submit control.
3. IF a required expense field remains unresolved or has multiple plausible matches THEN the dashboard SHALL ask the user to resolve it before showing a confirmation card.
4. WHEN a valid create request is complete THEN the dashboard SHALL display a preview with description, amount, date, account, and category.
5. WHILE a proposal is pending, the system SHALL leave the transaction data unchanged.
6. WHEN the user confirms a valid create proposal THEN the API SHALL persist exactly one `OUTCOME` transaction with the proposed fields.
7. WHEN a confirmation returns a committed outcome THEN the dashboard SHALL refresh the transaction and balance data.
8. IF the model times out or returns output that cannot be validated THEN the dashboard SHALL show a retryable error without a confirmation card for that request.
9. IF the message requests an unsupported action THEN the dashboard SHALL explain the supported actions and offer no confirmation card.

**Independent test:** Send “Gastei R$ 45,90 no almoço ontem”, supply missing details, confirm, and check the expense and balance.

### S2. Cancel or replace a preview (P1)

**Acceptance Criteria**

10. WHEN the user cancels a proposal THEN the dashboard SHALL discard its local draft and dismiss the confirmation card.
14. IF the account or category no longer matches the saved preview THEN confirmation SHALL return 409 and require a new preview.

**Independent test:** Cancel a prepared expense. Prepare another, rename its account in the manual UI, and confirm the old preview to observe the conflict.

### S3. Recover and preserve account boundaries (P1)

**Acceptance Criteria**

16. IF a chat API request is unauthenticated THEN the API SHALL return 401 and the dashboard SHALL use its existing sign-in flow.
17. IF the proposal belongs to another user THEN the API SHALL return 404 without changing any transaction.
18. The chat API SHALL scope all candidate lookups and writes to the authenticated user's data.
19. WHEN a successful confirmation is repeated, including concurrently, THEN the API SHALL return the same committed outcome without a second mutation while the receipt is retained.
20. IF an unconfirmed proposal has expired and is still retained THEN the API SHALL return 409 without changing any transaction.
21. IF the per-user interpretation limit is exceeded THEN the API SHALL return 429 and the dashboard SHALL indicate that the user can retry later.
22. IF the confirmation write fails before commit THEN the API SHALL leave both the financial data and the proposal outcome unchanged.
23. IF confirmation returns a server error or the response is lost THEN the dashboard SHALL allow a retry with the same proposal ID.
24. WHEN the chat is configured for local inference THEN the chat API SHALL send interpretation requests only to the configured local endpoint.
25. WHEN the deployment switches adapters THEN the chat API SHALL retain the same message and confirmation contracts.
26. IF the local inference endpoint is unavailable THEN the chat API SHALL return 503 without sending the message to a hosted service.

**Independent test:** Confirm the same proposal concurrently, retry after a lost response, and attempt confirmation from a second account.

## Out of scope

| Excluded | Why |
| --- | --- |
| Deletion, income, edits, transfers, and account or category management | This first release records expenses. The [conversational rollout](../../ai-capabilities.md#rollout) adds deletion through the same preview and confirmation flow. |
| Bulk, scheduled, or recurring actions | Each preview corresponds to one expense. |
| Undo and chat history across reloads | This workflow only needs in-session draft context and a confirmed receipt for retries. |
| Messaging-platform or bank integrations | The entry point is the authenticated Fincheck dashboard. |

## Assumptions

| Assumption | Chosen default | Rationale | Confirmed? |
| --- | --- | --- | --- |
| Language and dates | English UI, English or Brazilian Portuguese messages, and BRL. Resolve relative dates in the browser's reported time zone and pass the resolved calendar date using the existing transaction form's date convention. Ask for the date if absent. | Fits the dashboard's BRL display and keeps relative dates predictable around midnight. | n |
| Confirmation | Require an explicit button press to create the expense. | Lets the user verify inferred fields before committing the expense. | n |
| Proposal lifetime | 15 minutes to confirm and 24 hours of receipt retention after commit. Remove expired records after their respective windows. | Covers short interruptions and lost responses while limiting storage of financial details in proposals. These are provisional defaults. | n |
| Model and operations | Use Ollama locally or Gemini for hosted inference. Start with 10 messages per user per minute per API instance and a 30-second provider timeout. Tune those defaults and choose the deployment model after trials with fictitious Portuguese requests. | Preserves the API contract while comparing field extraction and ambiguity handling with representative inputs. | n |

**Open questions:** none for the proposed feature behavior. Provider selection remains a go-live decision. Prototype with fictitious data until the project's data handling and cost requirements are met.

## Observable

| Surface | Decision | Landing |
| --- | --- | --- |
| Dashboard chat | Empty, loading, error, unauthorized | AC 1, 2, 8, 16, 21 |
| Dashboard chat | Chronological conversation, one active proposal, exact fields before confirmation | AC 4, 10 |
| Dashboard chat | Confirmation and results | AC 5, 6, 7, 10 |
| Messages API | Response shape, input errors, auth, and rate limiting | Surface, AC 3, 8, 9, 16, 18, 21, 24–26 |
| Confirm API | Outcome, auth, conflicts, retries, and atomic failure | Surface, AC 14, 16–20, 22, 23 |
| Confirm API | Rate limiting | n/a - confirmation does not invoke the model and applies at most one mutation per proposal. |
| Both routes | Versioning | n/a - first-party API used by the dashboard in this release. |

## Sources

- [Fincheck README](../../../README.md) documents the existing expense workflow.
- [CreateTransactionDto](../../../api/src/modules/transactions/dto/create-transaction.dto.ts) defines the required create fields.
- [TransactionsService](../../../api/src/modules/transactions/transactions.service.ts) defines the existing ownership and create behavior.
- [Ollama structured outputs](https://docs.ollama.com/capabilities/structured-outputs) and [Gemini structured outputs](https://ai.google.dev/gemini-api/docs/structured-output) document the adapter capabilities to verify with the selected models.
