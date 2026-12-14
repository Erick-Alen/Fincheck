# Fincheck AI capabilities

Proposed architecture and delivery order for the expense chat and related features. The [expense chat plan](features/expense-chat/plan.md) defines the first release.

The [action catalog](../docs/action-catalog.md) maps the current app to the chat and describes how to add an action to the model contract.

## Boundaries

| Area | Owns | Contract used by other features |
| --- | --- | --- |
| Transactions, accounts, and categories | Financial records, access rules, and writes | Use cases for scoped lookups and confirmed writes. These are added or extended where needed in the existing NestJS modules. |
| Expense chat | Conversation draft, confirmation proposal, and confirmation receipt | Structured expense interpretation and the proposal lifecycle. |
| Model adapters | Provider configuration, request formatting, timeouts, response decoding, and provider error translation | Structured inference for a capability's prompt and schema. NestJS injects the configured implementation. |
| Each AI capability | Its prompt, output schema, validation, and handling of incomplete results | A purpose-specific operation such as interpreting an expense or suggesting a category. |

```mermaid
flowchart TD
    UI[Chat or form] --> UC[Fincheck use case]
    UC --> CAP[Capability contract]
    UC --> FIN[Finance modules]
    CAP --> ADAPTER[Configured model adapter]
    FIN --> DB[(PostgreSQL)]
    ADAPTER --> MODEL[Local or hosted model]
```

The use case passes only the inputs needed for that task to the model. Finance modules resolve user-owned entities and determine the authoritative values and records. Keep the initial layout within the existing NestJS API. The model runtime can run in a different process or host using the configured adapter.

## Conversational actions

Add explicit chat actions to the existing NestJS application. Define each action with a typed intent, its input schema, and an application handler. Derive the actions presented to the model from the actions the backend accepts. Keep the model adapter responsible for producing structured output and keep the action catalog as a human reference.

An API-wide tool mapping would make new routes available with less wiring, but each route would still need metadata for conversational input, authorization, and confirmation. Start with explicit actions so the chat gives the frontend and backend one place to define that behavior. Extend the existing chat once a second action needs it, beginning with expense deletion.

| Action group | Examples | Conversation behavior |
| --- | --- | --- |
| Read financial data | List accounts, check balances, find transactions, or list categories | Interpret the filters and query the signed-in user's data. Show the results or calculate totals in the backend. |
| Change financial data | Create, edit, or delete an expense, income entry, or bank account | Resolve the target and ask a focused question if a required detail is missing or several records match. Show the proposed change and require explicit confirmation in the app. |
| Control the interface | Show balances, open filters, open the profile, or sign out | Return a known UI action and let the frontend invoke an existing control. Route sign-in and registration to their dedicated screens. |

For financial changes, reuse the existing proposal lifecycle. A proposal identifies the action, the signed-in user, the validated payload, and its expiration. The UI confirms a proposal by ID. The backend rechecks the target and commits the change with its receipt in a database transaction. A retry returns the original receipt. For an edit or deletion, check that the record still matches the preview and require a fresh preview if it changed.

### Rollout

Use one lean specification for the conversational rollout. Write the shared message, preview, and confirmation rules once. Track each action in a table with an example request, expected result, and any acceptance criteria specific to that action. Deliver the actions in batches.

1. **Delete one expense**. The chat now reuses the transaction deletion rules and looks up only the user's saved expenses. It shows a choice for ambiguous matches and requires confirmation for the selected expense. An expired proposal or a changed or removed target requires a new request. Expense creation and its existing proposals remain supported.
2. **List transactions, check balances, and list accounts and categories.** Use validated dates, account and category references, and transaction types.
3. **Record income, edit saved transactions, and delete income.** Reuse the financial proposal and confirmation flow.
4. **Create, edit, and delete bank accounts.** Account deletion shows the number of linked transactions and rechecks which transactions are linked at confirmation.
5. **Use dashboard and session controls.** Hide or show amounts, open filters, view the profile, or choose to sign out and open an auth form. Custom account types remain in the product backlog.

For each rollout, test the conversation contract with a deterministic model substitute and verify database effects in integration tests. Run the same English and Portuguese examples against each model adapter to compare interpretation and clarification. For writes, cover cancellation, expired previews, access by another user, stale targets, and repeated confirmation.

### Test matrix

| Dimension | Cases and expected behavior |
| --- | --- |
| Calendar | Verify today and yesterday, a selected day, an entire month or year, and an inclusive range. Cover a leap day, a month and year boundary, and the same instant in local time and UTC. Compare the dashboard and chat for the same month. |
| Transactions | Verify expense and income entries, an edit that moves a transaction to a different date and account, a category that matches the transaction type, and deletion of each type. Check totals and matching rows for account, category, and type filters. |
| Accounts | Verify checking, cash, and investment accounts, opening balances with cents, account updates, and deletion with linked transactions. Add a linked transaction after the preview and verify that confirmation requires a new preview. |
| Conversation | Verify no match, a unique match, duplicate matches, a canceled preview, a stale target, an expired preview, a failed commit, and a repeated confirmation. Verify English and Portuguese intent extraction against the local model. |
| Sessions and controls | Verify two authenticated users, requests without a session, lost sessions, signed-in profile, amount visibility, filters, and routing to a credential form after explicit sign-out. |

## Delivery order and reuse

| Order | Capability | Reuse | New work |
| --- | --- | --- | --- |
| 1 | Record expenses in chat | Existing transaction rules, ownership checks, and dashboard refresh | Intent extraction, clarification, and a confirmation flow safe to retry. |
| 2 | Suggest an expense category | Category lookup scoped to the current user and expense type | A category suggestion operation callable from both chat and the form. Start with explicit category hints and matches from the user's previous categorizations. Compare model suggestions if those rules leave common cases unresolved. The user can correct or ignore suggestions. |
| 3 | Query expenses in natural language | Provider adapter and finance-owned expense filters | A read-only query contract with allowed filters and aggregates. PostgreSQL computes totals and supplies the matching rows shown to the user. |
| 4 | Capture an expense from a receipt | The create-expense draft, validation, and confirmation flow | Image extraction for merchant, date, and total. A vision-capable adapter can be configured for this capability when it ships. |
| 5 | Summarize monthly spending | Aggregates and supporting transactions from the query feature | A comparison across periods and optional text generated from those figures. Show the underlying values and links to the records. |

Extract common request handling for model calls when a second capability uses it. Keep prompts and output schemas close to their feature. Reuse the draft and confirmation flow for receipt capture when both inputs produce the same expense payload. Category suggestions and read-only queries have their own lifecycles.

The conversational rollout covers existing app operations. Category suggestions, receipt capture, and spending summaries can follow their own product priorities.

## Operation and growth

- Verify business rules with a deterministic fake at the model boundary. Evaluate real providers using the same fictitious examples per capability and record field accuracy, clarification behavior, and latency. Keep a separate check for ownership and retry behavior against PostgreSQL.
- Attribute request duration and failures to the capability, provider, and model. Exclude raw financial messages, receipt contents, and credentials from logs. A failed local request stays within the configured deployment's retry flow.
- Keep manual entry available during inference outages. A failed suggestion leaves category selection available. An invalid extraction leaves the draft open for correction.
- Add independent rate or concurrency limits when measurement shows that receipt processing competes with chat requests. Consider background processing if measured receipt processing times make the interactive flow unreliable. Consider a separate deployment when resource or release needs justify operating it independently.

Use the rollout specification for actions that share the chat contract. Write a separate spec when a feature needs a new product decision or a different workflow, such as receipt capture.

## Current references

- [Transaction service](../api/src/modules/transactions/transactions.service.ts)
- [Create transaction contract](../api/src/modules/transactions/dto/create-transaction.dto.ts)
- [Database schema](../api/prisma/schema.prisma)
