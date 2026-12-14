# Fincheck backlog

## Account management

### Custom account types

The type selector offers Checking account, Investment, and Cash. Let users add and reuse their own types, such as Savings, from the **Type** selector in the account form. Make the same options available in the dashboard and when creating an account from chat.

Keep the three built-in types available and preserve the type of every existing account during migration. Custom types belong to the signed-in user. An archived type stays visible on accounts that use it and disappears from the options for new accounts.

## Expense chat

### Match the dashboard selectors

The expense preview editor uses the browser's default dropdown menu for **Account** and **Category**. Reuse the dashboard's select component so both fields match the rest of Fincheck. Verify that the current selection stays visible and that users can change it with a keyboard or on a small screen. List expense categories only.

### Format the amount in BRL

Format the **Amount (BRL)** input consistently with the dashboard while preserving direct entry in reais. Typing `40` means **R$ 40,00**, and typing `40,50` means **R$ 40,50**. Show the formatted amount with two decimal places when the field loses focus or the user opens the preview. For example, `40000` displays as **R$ 40.000,00**. Reject input with more than two decimal places and send the validated amount to the chat API as integer centavos.
