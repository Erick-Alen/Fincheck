# Historical Analytics Dashboard & 12-Month Idempotent Seed (PR 2.1)

Profile: light
Roadmap row: **2.1** in [`docs/roadmap.md`](../../../docs/roadmap.md)
Companion ADR: [`docs/adr/0010-historical-analytics-and-category-budgets.md`](../../../docs/adr/0010-historical-analytics-and-category-budgets.md)

## Problem

Fincheck currently exposes only single-month transaction lists (`GET /transactions?month=&year=`) and a minimal 8-transaction demo seed spanning the last 20 days. Users cannot view multi-month cashflow trends, inspect expense distribution across categories over 6–12 months, or set monthly spending limits per category with overspend warnings.

When this ships:

- `api/prisma/seed-demo.ts` idempotently seeds **12 full months** of realistic income, expense, cash, and investment transactions plus default category budgets for a demo user (and ensures `emailVerifiedAt` is populated). Running `seed:demo` twice produces `0` duplicate accounts, categories, transactions, or budgets.
- PostgreSQL stores per-user monthly category spending limits in `category_budgets` (`unique (user_id, category_id)`, `CHECK (monthly_limit > 0)`, cascade delete on user/category removal), plus an index on `transactions(user_id, date)` for fast historical range aggregation.
- `AnalyticsModule` exposes:
  - `GET /analytics/summary` — server-side PostgreSQL aggregation returning monthly income/outcome/net cashflow (zero-filled across the requested period), period totals & savings rate, category expense breakdown with `%` of total, and focus-month budget utilization with `ok` / `warning` (`>= 80%`) / `exceeded` (`>= 100%`) alerts.
  - `GET /budgets`, `PUT /budgets/:categoryId`, and `DELETE /budgets/:categoryId` — caller-scoped category budget management protected by `AuthGuard` (respecting the 30-day deletion grace period read-only invariant and recording `BUDGET_UPSERTED` / `BUDGET_DELETED` audit events).
- The Frontend Dashboard provides an **Overview | Analytics** view switcher with a responsive, dark-mode-ready, CSP-compliant Historical Analytics Dashboard (period selector, KPI cards, 12-month cashflow SVG chart, category breakdown, and budget progress bars with overspend alerts and inline limit editing).

## Schema & Indexes

```prisma
model CategoryBudget {
  id           String   @id @default(uuid()) @db.Uuid
  userId       String   @map("user_id") @db.Uuid
  categoryId   String   @map("category_id") @db.Uuid
  monthlyLimit Float    @map("monthly_limit")
  createdAt    DateTime @default(now()) @map("created_at")
  updatedAt    DateTime @updatedAt @map("updated_at")

  user     User     @relation(fields: [userId], references: [id], onDelete: Cascade)
  category Category @relation(fields: [categoryId], references: [id], onDelete: Cascade)

  @@unique([userId, categoryId])
  @@index([userId])
  @@map("category_budgets")
}
```

Additional index on `Transaction`: `@@index([userId, date])`.
Database constraint: `CHECK ("monthly_limit" > 0)`.

## API Contracts

### `GET /analytics/summary`
- **Auth:** `AuthGuard` required; `GET` permitted during 30-day deletion grace period.
- **Query DTO:**
  - `months?: number` (integer `1..24`, default `12`; ignored when `year` is supplied)
  - `year?: number` (integer `2000..2100`; selects Jan–Dec of that calendar year)
  - `month?: number` (integer `0..11`; optional focus month for budget utilization, defaults to the latest month in the selected range)
  - `timeZone?: string` (valid IANA timezone, default `'UTC'`)
- **SQL Aggregation:**
  - Strictly parameterized `Prisma.sql` queries scoped to `user_id = ${userId}::uuid` and `[rangeStart, rangeEnd)`.
  - Query 1: Monthly cashflow grouped by local year/month in `timeZone`, zero-filled in service order.
  - Query 2: Expense category totals across `[rangeStart, rangeEnd)` with `FILTER (WHERE date >= focusStart AND date < focusEnd)` for focus-month spend in a single pass (zero N+1 queries).
  - Query 3: Caller's `category_budgets` joined with `categories`.
- **Budget Thresholds:**
  - `utilizationPercent = round((spent / monthlyLimit) * 100, 1)`
  - `status`: `'exceeded'` when `utilizationPercent >= 100`, `'warning'` when `>= 80`, else `'ok'`.

### `GET /budgets`
- Returns caller's category budgets ordered by category name. Permitted during 30-day grace period.

### `PUT /budgets/:categoryId`
- **Body:** `{ monthlyLimit: number }` (positive finite number, max 2 decimal places, `<= 1_000_000_000`).
- **Rules:** Category must belong to caller (`404` otherwise) and have `type === 'OUTCOME'` (`400` if `INCOME`). Upserts `(userId, categoryId)` and logs `BUDGET_UPSERTED`. Rejected with `403 ACCOUNT_PENDING_DELETION` during grace period.

### `DELETE /budgets/:categoryId`
- Deletes caller's budget for `:categoryId` (`204 No Content`, `404` if absent) and logs `BUDGET_DELETED`. Rejected with `403 ACCOUNT_PENDING_DELETION` during grace period.

## 12-Month Idempotent Seed Contract

- `seedDemoForUser(prisma, email, now?)` in `api/prisma/seed-demo.ts`:
  - Ensures `emailVerifiedAt` is set on the target user.
  - Ensures all `defaultCategories` exist.
  - Ensures 3 demo accounts (`Nubank`, `Carteira`, `AUVP Investimentos`) exist.
  - Seeds 12 calendar months of realistic transactions (`INCOME` and `OUTCOME` across all 3 accounts and major categories) using deterministic month-scoped signatures so a second run creates `0` duplicates.
  - Seeds default monthly category budgets (including categories that land in `ok`, `warning`, and `exceeded` states in the current month) idempotently without overwriting existing user-configured limits.

## Landing (One-way Doors)

| One-way door | Literal shape | Alternative rejected |
| --- | --- | --- |
| 1. `category_budgets` schema & uniqueness | One monthly limit per `(user_id, category_id)` (`Float` matching `transactions.value` with `CHECK (monthly_limit > 0)` and cascade deletes). | Per-month budget rows: forces users to recreate budgets every month and complicates UX for steady monthly targets. |
| 2. Server-side PostgreSQL `$queryRaw` aggregation | Parameterized `Prisma.sql` `GROUP BY` + `FILTER (WHERE ...)` in `AnalyticsService`, returning pre-aggregated monthly & category series. | Fetching 12 months of raw transactions into Node.js or browser: degrades memory/latency as transaction volume grows and breaks server-side aggregation guarantees. |
| 3. Zero-dependency SVG chart in Frontend | Custom responsive SVG grouped bar + net-cashflow line chart using Tailwind tokens. | Adding `recharts`/`chart.js`: avoids extra bundle bloat, React 18 peer conflicts, and inline style/script CSP friction. |

## Acceptance Criteria (EARS)

1. **AC 1 (12-Month Idempotent Seed):** WHEN `seedDemoForUser` runs twice for the same user, THE FIRST RUN SHALL verify the user's email and create 12 months of transactions, 3 accounts, and default category budgets; AND THE SECOND RUN SHALL create `0` accounts, `0` categories, `0` transactions, and `0` budgets.
2. **AC 2 (Server-Side Cashflow & Category Aggregation):** WHEN an authenticated user calls `GET /analytics/summary`, THE API SHALL compute monthly income/outcome/net cashflow, period totals, and category percentages server-side in PostgreSQL scoped strictly to `userId`, zero-filling empty months.
3. **AC 3 (Category Budgets & Overspend Alerts):** WHEN a user sets a monthly limit via `PUT /budgets/:categoryId`, THE API SHALL enforce ownership and `OUTCOME` category type, persist the limit, AND report `'warning'` at `>= 80%` utilization and `'exceeded'` at `>= 100%` utilization in `GET /analytics/summary`.
4. **AC 4 (Grace Period & Caller Isolation):** WHEN an account is in the 30-day deletion grace period, `AuthGuard` SHALL permit `GET /analytics/summary` and `GET /budgets` (`200`) and reject `PUT`/`DELETE /budgets/:categoryId` (`403 ACCOUNT_PENDING_DELETION`); AND no user SHALL ever read or mutate another user's analytics or budgets.
5. **AC 5 (Frontend Historical Analytics Dashboard):** WHEN a user switches to the Analytics view in the Dashboard, THE UI SHALL display period controls (`6M` / `12M` / `Year`), KPI cards, the 12-month cashflow chart, category breakdown, and budget progress bars with warning/exceeded alerts and inline limit editing, respecting dark mode, CSP, and the values-visibility toggle.
