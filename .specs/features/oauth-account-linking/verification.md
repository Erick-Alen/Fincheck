# OAuth account linking, unlinking, and initial password verification

Verdict: **PASS**
Profile: light
Round: 1
Verified: 2026-12-27
Plan: `.specs/features/oauth-account-linking/plan.md`
Checks: `.specs/features/oauth-account-linking/checks.md`
Summary: 5/5 checks passed (S1: 2/2, S2: 2/2, S3: 1/1).

## Check Results

| Check | Status | Proof | Implementation |
| --- | --- | --- | --- |
| C1 | PASS | `api/src/modules/auth/oauth-linking.spec.ts:134-214` | `api/src/modules/auth/auth.controller.ts:88-105`, `api/src/modules/auth/auth.service.ts:338-447` |
| C2 | PASS | `api/src/modules/auth/oauth-linking.spec.ts:216-294` | `api/src/modules/auth/auth.service.ts:362-447`, `api/src/modules/users/users.controller.ts:42-56` |
| C3 | PASS | `api/src/modules/auth/oauth-linking.spec.ts:296-338` | `api/src/modules/users/users.controller.ts:42-50`, `api/src/modules/users/users.service.ts:286-334` |
| C4 | PASS | `api/src/modules/auth/oauth-linking.spec.ts:340-388` | `api/src/modules/users/users.controller.ts:52-56`, `api/src/modules/users/users.service.ts:336-368`, `api/src/modules/auth/auth.service.ts:196` |
| C5 | PASS | `frontend/src/view/components/ConnectedAccountsModal.test.tsx:17-142` | `frontend/src/view/components/UserMenu.tsx:34-48`, `frontend/src/view/components/ConnectedAccountsModal.tsx:34-200`, `frontend/src/view/pages/OAuthCallback/index.tsx:23-99`, `frontend/src/app/services/authService/providers.ts:36-47`, `frontend/src/app/services/usersService/connections.ts:16-28` |

## Evidence

### S1: Authenticated OAuth linking and conflict handling

- **C1 (PASS):** `api/src/modules/auth/oauth-linking.spec.ts:134-214` (`links a different-email social account to the signed-in user`) verifies an authenticated `@live.com` user calls `GET /auth/oauth/google/link/start` (`:138-145`) and `POST /auth/oauth/google/link/callback` (`:154-160`) with a verified `@gmail.com` profile, `OAuthAccount` points to the `@live.com` `userId` (`:162-170`), subsequent public `POST /auth/oauth/google/callback` resolves to `erick.alen@live.com` (`:173-194`), and re-linking the same identity returns `200` idempotently (`:197-213`). Verified against `OAuthLinkController` (`api/src/modules/auth/auth.controller.ts:88-105`) and `AuthService.startOAuthLink` / `completeOAuthLink` (`api/src/modules/auth/auth.service.ts:338-447`).
- **C2 (PASS):** `api/src/modules/auth/oauth-linking.spec.ts:216-294` (`rejects mismatched user state, unverified email, and cross-account link conflicts`) verifies `401` on unauthenticated calls across all 5 endpoints (`:222-229`), `400` on unknown provider (`:232-236`), `400` when `state` belongs to another user (`:239-249`), `400` when `emailVerified` is `false` (`:252-262`), `409 Conflict` when `(provider, providerAccountId)` already belongs to another user (`:265-278`), and `503` when the provider is unconfigured (`:281-293`). Verified against `AuthService.completeOAuthLink` (`api/src/modules/auth/auth.service.ts:362-447`).

### S2: Safe unlinking and initial password setup

- **C3 (PASS):** `api/src/modules/auth/oauth-linking.spec.ts:296-338` (`prevents unlinking the last sign-in method until another method exists`) verifies an OAuth-only user (`hasPassword: false`, `linkedProviders: ['google']`) receives `400` from `DELETE /users/me/connections/google` with the link preserved (`:308-317`), and after setting a password via `POST /users/me/password` (`:320-324`), `DELETE /users/me/connections/google` succeeds with `200` (`:326-330`) and `GET /users/me/connections` reflects `hasPassword: true` and `linkedProviders: []` (`:332-337`). Verified against `UsersController` (`api/src/modules/users/users.controller.ts:42-50`) and `UsersService.getConnections` / `unlinkOAuthProvider` (`api/src/modules/users/users.service.ts:286-334`).
- **C4 (PASS):** `api/src/modules/auth/oauth-linking.spec.ts:340-388` (`allows OAuth-only users to set an initial password and sign in`) verifies `POST /users/me/password` rejects a short password with `400` (`:344-348`), accepts an 8+ char password with `200` (`:351-355`) enabling `POST /auth/signin` (`200`, `:357-361`), and `POST /auth/reset-password` also works for OAuth-only users (`password === null`) enabling `POST /auth/signin` (`200`, `:364-387`). Verified against `UsersService.setPassword` (`api/src/modules/users/users.service.ts:336-368`) and `AuthService.resetPassword` (`api/src/modules/auth/auth.service.ts:196`).

### S3: Frontend connected accounts modal and link callback

- **C5 (PASS):** `frontend/src/view/components/ConnectedAccountsModal.test.tsx:17-142` (`manages connected OAuth providers, initial password, and link callback`) verifies opening **Connected accounts** from `UserMenu` (`:71-74`), confirming `Disconnect Google` is disabled while `hasPassword === false` (`:76-77`), setting an initial password via `POST /users/me/password` (`:79-86`), disconnecting Google via `DELETE /users/me/connections/google` (`:88-93`), initiating Microsoft link via `GET /auth/oauth/microsoft/link/start` (`:95-104`), and mounting `/oauth/callback/microsoft?mode=link&code=c1&state=s1` to assert `POST /auth/oauth/microsoft/link/callback` navigates to `/` (`:116-141`). Verified against `UserMenu` (`frontend/src/view/components/UserMenu.tsx:34-48`), `ConnectedAccountsModal` (`frontend/src/view/components/ConnectedAccountsModal.tsx:34-200`), and `OAuthCallback` (`frontend/src/view/pages/OAuthCallback/index.tsx:23-99`).

## Commands Run

- `TEST_DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' npm --prefix /home/erick/dev/jstack/Fincheck/api test -- oauth-linking.spec.ts` — Exit 0 (`tsc --noEmit` + `vitest run oauth-linking.spec.ts`: 1 test file passed, 4/4 tests passed in 3.71s).
- `TEST_DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' npm --prefix /home/erick/dev/jstack/Fincheck/api test && npm --prefix /home/erick/dev/jstack/Fincheck/api run build` — Exit 0 (`tsc --noEmit` + full `vitest run`: 11 test files passed, 172/172 tests passed in 23.82s; `nest build` succeeded).
- `npm --prefix /home/erick/dev/jstack/Fincheck/frontend test && npm --prefix /home/erick/dev/jstack/Fincheck/frontend run build` — Exit 0 (7 test files passed, 45/45 tests passed in 10.65s; `tsc && vite build` succeeded in 2.05s).
- `npm --prefix /home/erick/dev/jstack/Fincheck/frontend test -- ConnectedAccountsModal.test.tsx -t "manages connected OAuth providers, initial password, and link callback"` — Exit 0 (1 test file passed, 1/1 test passed in 1.00s).

## Observations

- All 5 checks (`C1`–`C5`) passed with zero skipped or relaxed assertions. Both backend (`api`) and frontend (`frontend`) TypeScript checks, test suites, and production builds succeeded cleanly.
