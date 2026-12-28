# ADR-0001: In-house OAuth 2.0 (PKCE), Email OTP, and RBAC

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

Fincheck needed social sign-in (starting with Google and Microsoft accounts, including personal `@live.com` / `@outlook.com` addresses), passwordless email OTP sign-in, and role-based access control (`USER` / `ADMIN`), while keeping full ownership of user records, session revocation (`tokenVersion`, `passwordChangedAt`), and local development without external SaaS dependencies.

## Decision

Implement authentication in-house inside `api/src/modules/auth/`:

1. **Extensible `OAuthProviderRegistry`:** defines an `OAuthProviderAdapter` interface (`isConfigured`, `buildAuthorizationUrl`, `exchangeCode`) with `GoogleOAuthAdapter` and `MicrosoftOAuthAdapter` (using tenant `common` so both Entra ID and personal Microsoft accounts can sign in).
2. **Authorization Code + PKCE (`S256`) + signed `state`:** `GET /auth/oauth/:provider/start` generates a 32-byte `code_verifier`, hashes it with SHA-256 (`S256`), and signs a short-lived JWT `state` (`kind: 'oauth_state'`, 10m TTL) verified on `POST /auth/oauth/:provider/callback`.
3. **Verified-email auto-linking on sign-in:** if a social login returns `emailVerified === true` matching an existing `User.email`, it links the `(provider, providerAccountId)` row to that user; unverified social emails are rejected (`400`).
4. **Passwordless Email OTP:** 6-digit SHA-256 hashed codes (`email_otp_codes`) with 15-minute TTL, per-user/IP rate limits, `FOR UPDATE` row locking, and 5-attempt lockout.
5. **RBAC:** `User.role` (`USER` | `ADMIN`) embedded in `AuthGuard` request context and enforced by `RolesGuard` + `@Roles(...)`.

## Alternatives Considered

- **Amazon Cognito / Clerk:** faster initial setup, but introduces external vendor lock-in, separate user directories, and extra synchronization complexity for Fincheck's `tokenVersion` revocation and account-deletion lifecycle.

## Consequences

- Zero external auth SaaS cost and full integration with PostgreSQL/Prisma transactions.
- Adding a new OAuth provider (e.g., Apple or GitHub) requires only implementing `OAuthProviderAdapter` and registering it in `OAuthProviderRegistry`.
- `OAuthAccount` uses `@@unique([provider, providerAccountId])`, enabling multiple social providers per user.
