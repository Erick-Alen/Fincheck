# Fincheck AI capabilities

Proposed architecture and delivery order for the expense chat and related features. The [expense chat plan](features/expense-chat/plan.md) defines the first release.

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

## Delivery order and reuse

| Order | Capability | Reuse | New work |
| --- | --- | --- | --- |
| 1 | Record expenses in chat | Existing transaction rules, ownership checks, and dashboard refresh | Intent extraction, clarification, and a confirmation flow safe to retry. |
| 2 | Suggest an expense category | Category lookup scoped to the current user and expense type | A category suggestion operation callable from both chat and the form. Start with explicit category hints and matches from the user's previous categorizations. Compare model suggestions if those rules leave common cases unresolved. The user can correct or ignore suggestions. |
| 3 | Query expenses in natural language | Provider adapter and finance-owned expense filters | A read-only query contract with allowed filters and aggregates. PostgreSQL computes totals and supplies the matching rows shown to the user. |
| 4 | Capture an expense from a receipt | The create-expense draft, validation, and confirmation flow | Image extraction for merchant, date, and total. A vision-capable adapter can be configured for this capability when it ships. |
| 5 | Summarize monthly spending | Aggregates and supporting transactions from the query feature | A comparison across periods and optional text generated from those figures. Show the underlying values and links to the records. |

Extract common request handling for model calls when a second capability uses it. Keep prompts and output schemas close to their feature. Reuse the draft and confirmation flow for receipt capture when both inputs produce the same expense payload. Category suggestions and read-only queries have their own lifecycles.

Deletion is a follow-up to the expense chat. Reuse its preview and confirmation contract when deletion is specified.

## Operation and growth

- Verify business rules with a deterministic fake at the model boundary. Evaluate real providers using the same fictitious examples per capability and record field accuracy, clarification behavior, and latency. Keep a separate check for ownership and retry behavior against PostgreSQL.
- Attribute request duration and failures to the capability, provider, and model. Exclude raw financial messages, receipt contents, and credentials from logs. A failed local request stays within the configured deployment's retry flow.
- Keep manual entry available during inference outages. A failed suggestion leaves category selection available. An invalid extraction leaves the draft open for correction.
- Add independent rate or concurrency limits when measurement shows that receipt processing competes with chat requests. Consider background processing if measured receipt processing times make the interactive flow unreliable. Consider a separate deployment when resource or release needs justify operating it independently.

Use a separate spec for each feature as it becomes a delivery priority. Each spec should identify its existing dependencies, any new ownership or persistence, and what the user can verify.

## Current references

- [Transaction service](../api/src/modules/transactions/transactions.service.ts)
- [Create transaction contract](../api/src/modules/transactions/dto/create-transaction.dto.ts)
- [Database schema](../api/prisma/schema.prisma)
