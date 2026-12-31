# ADR-0010: Historical Analytics Server-Side Aggregation and Category Budgets (PR 2.1)

- **Status:** Accepted
- **Date:** 2026-12-31
- **Related Spec:** [`.specs/features/analytics-dashboard/plan.md`](../../.specs/features/analytics-dashboard/plan.md)
- **Roadmap Row:** PR **2.1** in [`docs/roadmap.md`](../roadmap.md)

## Context

Fincheck previously exposed only single-month transaction listings (`GET /transactions?month=&year=`) and a minimal 8-transaction demo seed covering 20 days. To support a 12-month historical financial dashboard with monthly/yearly cashflow trends, expense category breakdowns, and monthly spending-limit alerts without degrading API latency or leaking cross-tenant data, we needed:

1. A durable schema for user-defined category spending limits.
2. Fast, caller-scoped historical aggregations over 6–24 months of transactions.
3. A repeatable 12-month demo dataset for local demos and E2E verification.
4. A responsive, dark-mode-ready, CSP-compliant analytics UI.

## Decision

1. **Per-category monthly budget table (`category_budgets`) + transaction range index:**
   - Added `CategoryBudget` (`user_id`, `category_id`, `monthly_limit` with PostgreSQL `CHECK ("monthly_limit" > 0)`, unique `(user_id, category_id)`, `ON DELETE CASCADE` for both user and category).
   - Added a composite index `transactions_user_id_date_idx` on `transactions(user_id, date)` to accelerate historical window scans.
   - `BudgetsService` enforces category ownership (`404` for missing/foreign categories), restricts budgets to `OUTCOME` categories (`400` for `INCOME`), and records `BUDGET_UPSERTED` / `BUDGET_DELETED` events in `audit_logs`.
   - `BudgetsController` and `AnalyticsController` inherit global `AuthGuard`, automatically permitting `GET /analytics/summary` and `GET /budgets` during the 30-day deletion grace period while blocking `PUT`/`DELETE /budgets/:categoryId` with `403 ACCOUNT_PENDING_DELETION`.
2. **Server-side PostgreSQL aggregation (`AnalyticsService`):**
   - `GET /analytics/summary` accepts validated `months` (`1..24`, default `12`), `year` (`2000..2100`), `month` (`0..11`), and `timeZone` (IANA, default `UTC`).
   - Uses two parameterized `Prisma.sql` queries scoped to `user_id = ${userId}::uuid` and `[rangeStart, rangeEnd)`:
     1. Monthly cashflow grouped by local year and month (`(t.date AT TIME ZONE 'UTC') AT TIME ZONE ${timeZone}`), zero-filled across all months in the requested window.
     2. Category expense breakdown with PostgreSQL `SUM(...) FILTER (WHERE t.date >= focusStart AND t.date < focusEnd)` to compute both period totals and focus-month budget utilization in a single query (zero N+1 queries).
   - Budget status thresholds are deterministic: `ok` (`< 80%`), `warning` (`>= 80%` and `< 100%`), and `exceeded` (`>= 100%`).
3. **12-Month Idempotent Demo Seed (`api/prisma/seed-demo.ts`):**
   - Extracted `seedDemoForUser(prisma, email, now?)` and `buildDemoTransactions(now?)` to seed 12 full calendar months of realistic transactions across Checking, Cash, and Investment accounts plus default category budgets, while ensuring `emailVerifiedAt` is set.
   - Uses month-scoped deterministic transaction signatures and category-keyed budget checks so repeated runs produce `0` duplicates.
4. **CSP-Compliant Frontend Analytics Dashboard:**
   - Added an **Overview | Analytics** tab switcher in `Dashboard` (defaulting to `Overview` to preserve existing workflows) and a zero-dependency responsive SVG grouped bar + net-cashflow line chart using Tailwind light/dark tokens and honoring `valuesVisible`.

## Consequences

- Historical analytics scale cleanly on PostgreSQL with bounded query count (2 SQL aggregations + 1 budget lookup per request) and zero client-side aggregation over raw transaction rows.
- Category budgets enforce strict tenant isolation, `OUTCOME`-only semantics, positive DB-checked limits, and 30-day grace-period read-only compliance.
- Running `npm --prefix api run seed:demo -- <email>` repeatedly is safe and immediately populates a rich 12-month history with `ok`, `warning`, and `exceeded` budget states.
- Frontend bundle size and strict CSP (`script-src 'self'`) remain unaffected because the SVG chart requires no third-party charting runtime or inline scripts.
