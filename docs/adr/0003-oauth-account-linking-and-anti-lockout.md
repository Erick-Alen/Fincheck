# ADR-0003: Cross-email OAuth account linking, path-based callback, and anti-lockout guard

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

Users often have different email addresses on different identity providers (for example, `erick.alen@live.com` on Microsoft and `alen.erick98@gmail.com` on Google). Public OAuth login cannot safely merge two different email addresses automatically without risking account takeover. Users also need a safe way to disconnect providers without stranding an OAuth-only (`password: null`) account.

## Decision

1. **Authenticated link endpoints (`OAuthLinkController`):** `GET /auth/oauth/:provider/link/start` and `POST /auth/oauth/:provider/link/callback` live on a separate `@Controller('auth/oauth')` class without `@SetPublic()`, so `AuthGuard` enforces JWT authentication and supplies `@ActiveUserId()`.
2. **User-bound link `state` (`oauth_link_state`):** the signed JWT `state` embeds `userId` alongside `provider`, `codeVerifier`, and `redirectUri`, and `completeOAuthLink` verifies `state.userId === activeUserId` (`400` on mismatch) and `emailVerified === true`. If `(provider, providerAccountId)` already belongs to a different user, the API rejects with `409 Conflict`; re-linking to the same user is idempotent (`200`).
3. **Path-based callback route (`/oauth/callback/:provider/link`):** Microsoft Entra ID rejects query parameters such as `?mode=link` in registered Redirect URIs. Routing link callbacks through `/oauth/callback/:provider/link` (outside `AuthGuard isPrivate={false}` in the React router) works uniformly across both Google and Microsoft.
4. **Transactional anti-lockout guard & initial password (`UsersService`):** `DELETE /users/me/connections/:provider` runs inside `prisma.$transaction` and rejects `400` when `user.password === null` and no other `OAuthAccount` exists. OAuth-only users can set an initial 8+ character password via `POST /users/me/password` (or `POST /auth/reset-password`) before unlinking their last provider.

## Alternatives Considered

- **Query-string callback (`?mode=link`):** rejected by Microsoft Entra ID Redirect URI validation.
- **Unconditional unlink:** risks locking out OAuth-only users with no remaining sign-in method.

## Consequences

- Users can safely unify different-email Google and Microsoft identities into one Fincheck profile.
- OAuth-only users can transition to password + social login or unlink providers without lockout.
