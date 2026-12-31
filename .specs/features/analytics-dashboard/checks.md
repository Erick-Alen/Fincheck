# Historical Analytics Dashboard & 12-Month Seed Checks

Profile: light
Plan: `.specs/features/analytics-dashboard/plan.md`

## Verification Matrix

| Check | Requirement | Proof |
| --- | --- | --- |
| **C1** | 12-month demo seed idempotency & email verification (AC 1) | `cd api && npx vitest run src/modules/analytics/analytics.spec.ts -t "seedDemoForUser"` |
| **C2** | Server-side SQL aggregation, zero-filling, category percentages & period windows (AC 2) | `cd api && npx vitest run src/modules/analytics/analytics.spec.ts -t "AnalyticsService"` |
| **C3** | Category budgets CRUD, `OUTCOME`-only guard, ownership isolation, audit log & 80%/100% alert thresholds (AC 3) | `cd api && npx vitest run src/modules/analytics/analytics.spec.ts -t "BudgetsService"` |
| **C4** | DTO validation & 30-day deletion grace period read-only invariant (AC 4) | `cd api && npx vitest run src/modules/analytics/analytics.spec.ts -t "validation and grace period"` |
| **C5** | Frontend Analytics Dashboard rendering, period selector, alert states, inline budget editor & privacy toggle (AC 5) | `npm --prefix frontend test -- src/view/pages/Dashboard/components/Analytics/Analytics.test.tsx` |
| **C6** | Typecheck, regression suites & production builds | `cd api && npx tsc --noEmit && npx vitest run src/modules/analytics/ src/modules/transaction-chat/chat-dos-hardening.spec.ts`, `npm --prefix api run build`, `npm --prefix frontend test`, `npm --prefix frontend run build` |
