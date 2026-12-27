# OAuth account linking, unlinking, and initial password

## Problem

Users who sign in with one email (for example `erick.alen@live.com`) cannot link a Google or Microsoft account that uses a different email (`alen.erick98@gmail.com`) to their existing Fincheck profile. In addition, OAuth-only accounts (`password: null`) have no way to set a password, and there is no safe unlinking flow that prevents locking out the user's last sign-in method.

When this ships, an authenticated user can connect or disconnect Google and Microsoft accounts (even with different emails), see a clear `409 Conflict` if a social identity already belongs to another Fincheck user, and set an initial password before unlinking their last social provider.

## Flow

Reuses `OAuthProviderRegistry` (exists), `AuthGuard` (exists), `UsersController` (exists), `UserMenu` (exists), `OAuthCallback` (exists), and `Modal` (exists).

1. From `UserMenu` (exists), the user opens **Connected accounts** (`ConnectedAccountsModal`), which fetches `GET /users/me/connections` to show `hasPassword`, `enabledProviders`, and `linkedProviders`.
2. Clicking **Connect** for `google` or `microsoft` calls `GET /auth/oauth/:provider/link/start` (protected by `AuthGuard` (exists)), which returns a PKCE `S256` URL with an HMAC-signed `state` bound to `userId` (`kind: 'oauth_link_state'`, door 1).
3. After provider consent, `/oauth/callback/:provider?mode=link` posts `{ code, state, redirectUri }` to `POST /auth/oauth/:provider/link/callback`. `AuthService` (exists) verifies `state.userId === activeUserId`, exchanges the code, enforces `emailVerified === true`, rejects `409 Conflict` if `(provider, providerAccountId)` belongs to a different user, or creates the `OAuthAccount` link for `activeUserId`.
4. Clicking **Disconnect** calls `DELETE /users/me/connections/:provider`, which rejects `400` if the user has neither a password nor another linked OAuth provider (anti-lockout invariant, door 2).
5. OAuth-only users (`hasPassword === false`) can submit a new 8+ character password to `POST /users/me/password` (and `POST /auth/reset-password` also supports `password === null`).
6. out: `ConnectedAccountsModal` refreshes `GET /users/me/connections` and `/oauth/callback/:provider?mode=link` returns to `/`.

## Impact

| Front | What changes |
| --- | --- |
| Account menu & modal | Adds **Connected accounts** in `UserMenu` opening `ConnectedAccountsModal` with Connect/Disconnect buttons and **Set password** form; `OAuthCallback` handles `?mode=link`. |
| Domain | Extends `OAuthAccount` usage with explicit cross-email linking, last-login-method anti-lockout guard, and initial password setup for OAuth-only users. |
| Stored data | No schema migration required (`users.password` nullable and `oauth_accounts` already exist). |
| Backend auth & users | Adds `GET /auth/oauth/:provider/link/start`, `POST /auth/oauth/:provider/link/callback`, `GET /users/me/connections`, `DELETE /users/me/connections/:provider`, `POST /users/me/password`, and allows `password === null` in `resetPassword`. |

## Relations

```mermaid
erDiagram
    User ||--o{ OAuthAccount : "links across emails - unique provider + providerAccountId"
```

One-way constraints: `(provider, providerAccountId)` maps to at most one `User`; unlinking cannot leave a `User` with `password === null` and zero `OAuthAccount` rows.

## Surface

| Route | In | Out | Status |
| --- | --- | --- | --- |
| `GET /users/me/connections` | Bearer JWT | `{ hasPassword, enabledProviders, linkedProviders }` | `200` listed, `401` unauthenticated |
| `GET /auth/oauth/:provider/link/start` | Bearer JWT, `:provider`, `redirectUri` | `{ authorizationUrl }` | `200` url issued, `400` unknown provider, `401` unauthenticated, `503` unconfigured |
| `POST /auth/oauth/:provider/link/callback` | Bearer JWT, `:provider`, `{ code, state, redirectUri }` | `{ linked, provider }` | `200` linked, `400` invalid state/unverified email, `401` unauthenticated, `409` linked to another user |
| `DELETE /users/me/connections/:provider` | Bearer JWT, `:provider` | `{ unlinked, provider }` | `200` unlinked, `400` last sign-in method, `401` unauthenticated |
| `POST /users/me/password` | Bearer JWT, `{ password, currentPassword? }` | `{ message }` | `200` password set, `400` invalid/missing current password, `401` unauthenticated |

## Landing

| One-way door | Literal shape | Alternative rejected |
| --- | --- | --- |
| 1. User-bound OAuth link `state` (`oauth_link_state`) | Signed JWT `state` embeds `{ kind: 'oauth_link_state', provider, codeVerifier, redirectUri, userId }` and callback verifies `state.userId === activeUserId`. | Sharing the public login `state` without `userId` binding would expose account-linking CSRF across users. |
| 2. Anti-lockout unlink guard | `DELETE /users/me/connections/:provider` executes inside a transaction and rejects `400` when `password === null` and `otherOAuthCount === 0`. | Allowing unconditional unlinking would strand OAuth-only users with no password or social login. |

- Nothing else in this change is hard to reverse.

## Out of scope

- Automatic merging of two existing Fincheck accounts with separate transaction histories.

## Assumptions

- `OAuthProviderRegistry` (`google`, `microsoft`) is already configured via environment variables when testing live social linking.
- Open questions: None.

## Observable

| Event | Fields | Redacted |
| --- | --- | --- |
| `oauth_account_linked` | `provider`, `userId` | Authorization code, `code_verifier`, JWT |
| `oauth_account_link_conflict` | `provider`, `userId` | Other user's email or ID |
| `oauth_account_unlinked` | `provider`, `userId` | JWT |
| `password_updated` | `userId`, `initial` | Plaintext password |

## Sources

- Existing `AuthService`, `OAuthProviderRegistry`, `UsersController`, `UserMenu`, and `OAuthCallback` in `api/` and `frontend/`.

## Criteria

### S1: Authenticated OAuth linking and conflict handling (P1)

An authenticated user can link Google or Microsoft to their existing Fincheck account even when the social email differs, while conflicts with another user are rejected cleanly.

**Acceptance Criteria**

1. **AC 1:** When an authenticated user calls `GET /auth/oauth/:provider/link/start` and `POST /auth/oauth/:provider/link/callback` with a valid user-bound `state`, `AuthService` SHALL link `(provider, providerAccountId)` to that `userId` even if the social email differs from `User.email`, and subsequent public OAuth sign-in SHALL resolve to that same `userId`.
2. **AC 2:** When `POST /auth/oauth/:provider/link/callback` receives a `state` from a different user or an unverified email, `AuthService` SHALL return `400`; when `(provider, providerAccountId)` is already linked to another user, `AuthService` SHALL return `409 Conflict`.

### S2: Safe unlinking and initial password setup (P1)

Users can disconnect social providers only when another sign-in method remains, and OAuth-only users can set an initial password.

**Acceptance Criteria**

3. **AC 3:** When `DELETE /users/me/connections/:provider` is called for the user's sole login method (`password === null` and no other `OAuthAccount`), the API SHALL return `400` and preserve the link; once a password or second provider exists, unlinking SHALL succeed (`200`).
4. **AC 4:** When an OAuth-only user (`password === null`) calls `POST /users/me/password` with an 8+ character password (or completes `/auth/reset-password`), the API SHALL hash and store the password so `POST /auth/signin` succeeds.

### S3: Frontend connected accounts modal and link callback (P2)

The user menu exposes **Connected accounts** for linking, unlinking, and setting an initial password, and `/oauth/callback/:provider?mode=link` completes authenticated linking.

**Acceptance Criteria**

5. **AC 5:** When the user opens **Connected accounts** from `UserMenu`, `ConnectedAccountsModal` SHALL display `GET /users/me/connections`, allow setting an initial password (`POST /users/me/password`), disconnecting a provider (`DELETE /users/me/connections/:provider`), and initiating link (`GET /auth/oauth/:provider/link/start`), and `/oauth/callback/:provider?mode=link` SHALL call `POST /auth/oauth/:provider/link/callback` and return to `/`.
