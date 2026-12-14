# Fincheck action catalog

## Actions available today

The app column describes the dashboard and its underlying API. The chat column identifies the actions available in the current conversation flow and the entries with a proposed chat feature.

| Area | Action | App | Chat |
| --- | --- | --- | --- |
| Session | Register, sign in, sign out, or view the signed-in profile | Registration and sign-in forms, profile API, and user menu | View the profile or choose an explicit action to sign out or open an auth form |
| Dashboard | Hide or show amounts or open filters | Balance visibility preference and transaction filter dialog | Invoke the same dashboard controls |
| Accounts | List accounts and view individual or total balances | The API calculates each account balance. The dashboard sums the account balances | Show balances for the requested accounts |
| Accounts | Create an account | The form takes a name, type, opening balance, and color | Preview and confirm the account. Expense recording can also open the shared account form |
| Accounts | Edit an account | Edit the name, type, opening balance, or color | Find the account and preview the requested changes |
| Accounts | Delete an account | The confirmation dialog precedes deletion of the account and its transactions | Preview the account and its linked transaction count, then confirm |
| Transactions | List and filter expenses and income | Filter by month, year, account, or transaction type | Query by day, period, account, category, or transaction type and show totals |
| Transactions | Record an expense | The manual form and API create an expense | The model extracts one BRL expense. The user can edit the preview or confirm it |
| Transactions | Record income | The manual form and API create an income entry | Review the income, select an account or category if needed, and confirm |
| Transactions | Edit a saved expense or income entry | The dashboard opens the transaction editor | Select the matching transaction and confirm the updated details |
| Transactions | Delete a saved expense or income entry | The dashboard asks for confirmation before calling the delete API | Find one matching transaction and delete it after confirmation |
| Categories | List categories and select one for a transaction | The API lists the user's categories. Registration seeds the default set | List income or expense categories and resolve them during transaction entry or editing |

The current model contract lists all supported intents. For financial changes the app shows a preview and requires confirmation. **Edit details** changes the pending expense and opens a new preview. Auth forms handle credentials in the browser. See the [intent contract](../api/src/modules/transaction-chat/expense-intent.ts) and [chat implementation](../frontend/src/view/pages/Dashboard/components/ExpenseChat/index.tsx).

| What the user says | Expected behavior today |
| --- | --- |
| “Gastei R$ 45,90 no almoço ontem.” | Extract the expense with `amountCents: 4590` and resolve yesterday in the user's time zone. Ask for any field or account choice that is still needed. |
| “Apague o gasto do almoço de ontem.” | Find saved expenses that match. Ask the user to choose if several match, then show the selected expense and require **Delete expense** confirmation. |

The [product backlog](backlog.md) tracks custom account types and input improvements. The [AI capabilities plan](../.specs/ai-capabilities.md) also lists category suggestions, receipt capture, and monthly spending summaries.

The [chat action combination inventory](chat-action-combinations.md) maps all ordered pairs of current actions and the proposed dependency, confirmation, and failure rules. It is a proposal for review. Multiple actions in one message are not implemented.

The [December 5 browser validation report](validation/2026-12-05-chat/report.md) records expected and observed behavior, real-model responses, database effects, screenshots, and interaction gaps for the current chat journeys.

## How the catalog informs the model

Use this catalog as the reference for people writing specs and examples. The backend owns the set of actions enabled at runtime. Each enabled action has a typed intent, validation, and a specific application handler. The configured local or hosted model receives the descriptions and schemas for those enabled intents.

The model interprets the user's wording in English or Portuguese. The backend resolves account, category, and transaction references against the signed-in user's records. For a lookup, the backend runs the scoped query and returns the data used in the reply. For a financial change, the backend prepares a preview and writes after direct confirmation in the app.

Keep prompts short while the action set is small. Retrieval can later help with a larger body of help content or examples. The runtime action set remains an explicit backend contract.

## Entries for the conversational rollout

Each entry needs a request the user might send, the inputs needed to interpret it, the backend operation and its effects, and examples of successful and rejected requests. Keep the prompt and schema with the handler they support. Update this catalog when an action becomes available.

| Action | Status | Example request | Backend behavior |
| --- | --- | --- | --- |
| Query expenses | Available | “Quanto gastei com mercado em novembro?” | Resolve the period and category, query the user's expenses, and calculate the total in the backend. Return the total with the matching transactions. |
| Delete one expense | Available | “Apaga o gasto de R$ 45,90 do almoço de ontem.” | Find the user's matching expenses. Ask the user to choose if several match. Preview the identified expense and recheck it on confirmation. Only then delete it and refresh transactions and balances. |

For deletion, cover no match, multiple matches, a canceled or expired preview, changes to the target before confirmation, ownership, and retries. Use the same fictitious utterances across model providers. Verify the resulting transaction list and balance with the real application and database.

## Implementation references

- [Dashboard routes](../frontend/src/router/index.tsx) and [dashboard entry point](../frontend/src/view/pages/Dashboard/index.tsx)
- [Account API](../api/src/modules/bank-accounts/bank-accounts.controller.ts) and [balance calculation](../api/src/modules/bank-accounts/bank-accounts.service.ts)
- [Transaction API](../api/src/modules/transactions/transactions.controller.ts) and [transaction filters](../api/src/modules/transactions/transactions.service.ts)
- [Category API](../api/src/modules/categories/categories.controller.ts) and [default categories](../api/src/modules/categories/default-categories.ts)
- [Expense chat plan](../.specs/features/expense-chat/plan.md) and [proposal lifecycle](../api/src/modules/transaction-chat/transaction-chat.service.ts)
