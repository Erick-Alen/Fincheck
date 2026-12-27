# Account deletion and data export verification

Verdict: **PASS**
Profile: light
Round: 1
Verified: 2026-12-27
Plan: `.specs/features/account-deletion/plan.md`
Checks: `.specs/features/account-deletion/checks.md`
Summary: 7/7 checks passed (S1: 4/4, S2: 2/2, S3: 1/1).

## Check Results

| Check | Status | Proof | Implementation |
| --- | --- | --- | --- |
| C1 | PASS | `api/src/modules/users/account-deletion.spec.ts:88-133` | `api/src/modules/users/users.controller.ts:24-27`, `api/src/modules/users/users.service.ts:84-125`, `api/src/modules/auth/auth.guard.ts:36-40` |
| C2 | PASS | `api/src/modules/users/account-deletion.spec.ts:135-179` | `api/src/modules/users/users.controller.ts:29-33`, `api/src/modules/users/users.service.ts:127-183`, `api/src/modules/users/users.service.ts:280-301`, `api/prisma/schema.prisma:188-201` |
| C3 | PASS | `api/src/modules/users/account-deletion.spec.ts:181-212` | `api/src/modules/users/users.controller.ts:35-39`, `api/src/modules/users/users.service.ts:185-265`, `api/src/modules/auth/auth.guard.ts:53-62` |
| C4 | PASS | `api/src/modules/users/account-deletion.spec.ts:214-281` | `api/src/modules/users/users.service.ts:185-251` |
| C5 | PASS | `api/src/modules/users/account-deletion.spec.ts:283-330` | `api/src/modules/auth/auth.service.ts:95-101`, `api/src/modules/auth/auth.controller.ts:76-80`, `api/src/modules/auth/auth.service.ts:566-640` |
| C6 | PASS | `api/src/modules/users/account-deletion.spec.ts:332-361` | `api/src/modules/users/users.service.ts:267-278`, `api/prisma/schema.prisma:20-42` |
| C7 | PASS | `frontend/src/view/components/DeleteAccountModal.test.tsx:31-98` | `frontend/src/view/components/UserMenu.tsx:31-43`, `frontend/src/view/components/DeleteAccountModal.tsx:28-159`, `frontend/src/app/services/usersService/accountDeletion.ts:1-20` |

## Evidence

### S1: Data export and email-verified deletion scheduling

- **C1 (PASS):** `api/src/modules/users/account-deletion.spec.ts:88-133` verifies `GET /users/me/export` returns `401` when unauthenticated (`:89`) and `200` when authenticated (`:115-118`), returning `user` without `password` (`:120-126`) and `bankAccounts`, `categories`, and `transactions` scoped strictly to `caller.user.id` (`:127-132`). Verified against `UsersController.exportData` (`api/src/modules/users/users.controller.ts:24-27`) and `UsersService.exportUserData` (`api/src/modules/users/users.service.ts:84-125`).
- **C2 (PASS):** `api/src/modules/users/account-deletion.spec.ts:135-179` verifies `POST /users/me/delete/request` returns `401` unauthenticated (`:136`), sends a 6-digit `purpose: 'delete'` email via `PasswordResetMailer` (`:145-146`), stores a SHA-256 hash of `${userId}:${code}` in `account_deletion_codes` (`:148-150`), marks prior active codes consumed (`:152-158`), returns `503` on mailer error (`:160-165`), and enforces `429` rate limiting (`:167-178`). Verified against `UsersService.requestAccountDeletion` (`api/src/modules/users/users.service.ts:127-183`) and `enforceRateLimit` (`api/src/modules/users/users.service.ts:280-301`).
- **C3 (PASS):** `api/src/modules/users/account-deletion.spec.ts:181-212` verifies `POST /users/me/delete/confirm` with valid `code` and `confirmation: 'DELETE'` returns `200` with `scheduledPurgeAt` ~30 days ahead (`:190-206`), sets `deletedAt`, increments `tokenVersion` (`:196-202`), and causes `GET /users/me` with the prior JWT to return `401` (`:208-211`). Verified against `UsersService.confirmAccountDeletion` (`api/src/modules/users/users.service.ts:185-265`) and `AuthGuard.canActivate` (`api/src/modules/auth/auth.guard.ts:53-62`).
- **C4 (PASS):** `api/src/modules/users/account-deletion.spec.ts:214-281` verifies `POST /users/me/delete/confirm` returns `400` for `confirmation: 'NOPE'` (`:224-228`), locks the code after 5 wrong attempts so the valid code is rejected with `400` (`:230-242`), rejects expired codes with `400` (`:244-262`), and consumes the code on success (`:264-274`, after which the revoked JWT returns `401` on replay at `:276-280`). Verified against `UsersService.confirmAccountDeletion` (`api/src/modules/users/users.service.ts:185-251`, using `SELECT ... FOR UPDATE`).

### S2: Grace-period block, reactivation, and permanent purge

- **C5 (PASS):** `api/src/modules/users/account-deletion.spec.ts:283-330` verifies `POST /auth/signin` returns `403` with `code: 'ACCOUNT_PENDING_DELETION'` while `deletedAt !== null` (`:296-300`), `POST /auth/reactivate` rejects a wrong OTP with `400` (`:309-313`), and with a valid email OTP returns `200` with `{ accessToken }`, clears `deletedAt` and `scheduledPurgeAt` (`:315-324`), and restores `GET /users/me` (`200`) (`:326-329`). Verified against `AuthService.signin` (`api/src/modules/auth/auth.service.ts:95-101`) and `AuthService.reactivateAccount` (`api/src/modules/auth/auth.service.ts:566-640`).
- **C6 (PASS):** `api/src/modules/users/account-deletion.spec.ts:332-361` verifies `usersService.purgeExpiredDeletedAccounts(now)` deletes the user with `scheduledPurgeAt <= now` and its cascaded `BankAccount` rows (`purgedCount === 1`) while leaving the unexpired soft-deleted user (`scheduledPurgeAt > now`) intact. Verified against `UsersService.purgeExpiredDeletedAccounts` (`api/src/modules/users/users.service.ts:267-278`) and `api/prisma/schema.prisma:20-42`.

### S3: Frontend data export and delete-account modal

- **C7 (PASS):** `frontend/src/view/components/DeleteAccountModal.test.tsx:31-98` verifies opening **Delete account** from `UserMenu`, clicking **Export my data** (`GET /users/me/export`), clicking **Send verification code** (`POST /users/me/delete/request`), entering the 6-digit code and `DELETE`, submitting (`POST /users/me/delete/confirm`), clearing `ACCESS_TOKEN`, and navigating to `/login` (`Sign in` heading). Verified against `UserMenu` (`frontend/src/view/components/UserMenu.tsx:31-43`) and `DeleteAccountModal` (`frontend/src/view/components/DeleteAccountModal.tsx:28-159`).

## Commands Run

- `TEST_DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' npm --prefix /home/erick/dev/jstack/Fincheck/api test -- --reporter=verbose` — Exit 0 (`tsc --noEmit` + 10 test files, 168 tests passed, including all 6 tests in `src/modules/users/account-deletion.spec.ts`).
- `npm --prefix /home/erick/dev/jstack/Fincheck/frontend test -- --reporter=verbose` — Exit 0 (6 test files, 44 tests passed, including `src/view/components/DeleteAccountModal.test.tsx`).

## Observations

- `plan.md` Impact table mentions "`Login` surfaces `ACCOUNT_PENDING_DELETION` reactivation prompt", whereas `ACCOUNT_PENDING_DELETION` is currently returned by the API (`auth.service.ts:98,414,552`) and not yet wired into `frontend/src/view/pages/Login/`. None of AC 1–AC 7 or checks C1–C7 require a Login reactivation UI, so all 7 spec checks pass.
