# OAuth account linking, unlinking, and initial password checks

Profile: light
Plan: `.specs/features/oauth-account-linking/plan.md`

5 checks in 3 slices · 2 one-way doors · 0 open, of which 0 block

## Checks

### S1 - Authenticated OAuth linking and conflict handling · 6 files · 20 KB · ~5k

**C1** - Call `GET /auth/oauth/google/link/start` and `POST /auth/oauth/google/link/callback` as an authenticated user (`erick.alen@live.com`) with a different verified Gmail address (`alen.erick98@gmail.com`). Assert `200`, `OAuthAccount` points to the `@live.com` `userId`, and public `POST /auth/oauth/google/callback` signs into that same `userId`. (AC 1, Door 1)
Proof: `npm --prefix api test -- oauth-linking.spec.ts -t "links a different-email social account to the signed-in user"`

**C2** - Verify `POST /auth/oauth/google/link/callback` returns `401` unauthenticated, `400` when `state` belongs to another user or `emailVerified` is false, `409` when `(provider, providerAccountId)` already belongs to another user, and `503` if unconfigured on start. (AC 2, Door 1)
Proof: `npm --prefix api test -- oauth-linking.spec.ts -t "rejects mismatched user state, unverified email, and cross-account link conflicts"`

### S2 - Safe unlinking and initial password setup · 5 files · 16 KB · ~4k

**C3** - Verify `DELETE /users/me/connections/google` returns `400` when the user has `password === null` and no other provider, succeeds (`200`) once a password or second provider exists, and `GET /users/me/connections` reflects the updated state. (AC 3, Door 2)
Proof: `npm --prefix api test -- oauth-linking.spec.ts -t "prevents unlinking the last sign-in method until another method exists"`

**C4** - Verify an OAuth-only user (`password === null`) can set an initial password via `POST /users/me/password` (`200`) and then sign in via `POST /auth/signin` (`200`), and can also set a password via `POST /auth/reset-password` (`200`). (AC 4)
Proof: `npm --prefix api test -- oauth-linking.spec.ts -t "allows OAuth-only users to set an initial password and sign in"`

### S3 - Frontend connected accounts modal and link callback · 4 files · 16 KB · ~4k

**C5** - Open **Connected accounts** from `UserMenu`, set an initial password (`POST /users/me/password`), disconnect Google (`DELETE /users/me/connections/google`), initiate Microsoft link (`GET /auth/oauth/microsoft/link/start`), and mount `/oauth/callback/microsoft?mode=link&code=c1&state=s1` to assert `POST /auth/oauth/microsoft/link/callback` returns to `/`. (AC 5)
Proof: `npm --prefix frontend test -- ConnectedAccountsModal.test.tsx -t "manages connected OAuth providers, initial password, and link callback"`

## Coverage

| Set (size) | Member -> proof | Unproven |
| --- | --- | --- |
| `GET /users/me/connections` statuses (2) | `200` C3, C5 · `401` C2 | - |
| `GET /auth/oauth/:provider/link/start` statuses (4) | `200` C1, C5 · `400` C2 · `401` C2 · `503` C2 | - |
| `POST /auth/oauth/:provider/link/callback` statuses (4) | `200` C1, C5 · `400` C2 · `401` C2 · `409` C2 | - |
| `DELETE /users/me/connections/:provider` statuses (3) | `200` C3, C5 · `400` C3 · `401` C2 | - |
| `POST /users/me/password` statuses (3) | `200` C4, C5 · `400` C4 · `401` C2 | - |
| Landing doors (2) | user-bound `oauth_link_state` C1, C2 · anti-lockout unlink guard C3 | - |
| Relations constraints (1) | unique `(provider, providerAccountId)` conflict `409` C2 | - |

## Swept

- validation: C2, C4 (redirectUri, 8+ char password, optional currentPassword when password already set)
- failure modes: C2, C3 (mismatched user state, 409 conflict, last-method unlink block)
- idempotency: C1 (re-linking same `(provider, providerAccountId)` to same user returns 200 idempotently)
- authorization: C1, C2, C3, C4 (`AuthGuard` required on all link/unlink/connections/password routes)
- concurrency: C2, C3 (transaction + unique constraint `(provider, providerAccountId)` prevent race conflicts)
- data lifecycle: C1, C3 (`oauth_accounts` created on link and deleted on unlink)
- dependency failure: C2 (`OAuthProviderRegistry` unconfigured returns 503)
- state transitions: C1, C3, C4 (unlinked -> linked -> password set -> unlinked)
- observability: C1, C2, C3, C4 (structured logs without secrets or passwords)
