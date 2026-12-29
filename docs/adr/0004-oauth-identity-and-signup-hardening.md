# ADR-0004: OAuth identity, email verification, and browser-bound state hardening (H1, H2, M1)

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

The baseline security audit (`docs/security/2026-12-28-baseline-audit.md`) identified three interacting authentication defects:

1. **H1 (Microsoft unverified email & multi-tenant acceptance):** `MicrosoftOAuthAdapter` fell back to `preferred_username`, treated any email as verified when no explicit claim was present, queried Microsoft Graph `oidc/userinfo`, and defaulted `OAUTH_MICROSOFT_TENANT` to `common`.
2. **H2 (Unverified password signup + silent OAuth auto-linking + inconsistent email case):** `POST /auth/signup` issued an access token immediately without inbox proof, `completeOAuth` silently attached social identities to existing accounts by email (enabling pre-hijack), and `signup`/`signin` used case-sensitive `findUnique` while other flows used case-insensitive `findFirst`.
3. **M1 (Login CSRF on OAuth `state`):** the OAuth `state` JWT was self-contained and not bound to the browser that initiated the flow.

## Decision

1. **Normalized email storage with DB invariant:** every auth DTO normalizes `email` via `trim().toLowerCase()` at the boundary (`@NormalizeEmail()`), services perform exact `findUnique({ where: { email } })` lookups, and a SQL migration aborts on case-insensitive duplicates, normalizes existing rows, adds `CHECK ("email" = lower(btrim("email")))`, adds `email_verified_at` as `NULL`, and increments `token_version` for all existing password users.
2. **Password signup verification gate:** `POST /auth/signup` returns `201 { verificationRequired: true }` with no access token and mails a 6-digit code (`purpose: 'verify_email'`) stored in `email_otp_codes`. `POST /auth/verify-email` requires `{ email, code, password }` in one locked transaction (`SELECT ... FOR UPDATE`). `POST /auth/signin` returns `403 EMAIL_NOT_VERIFIED` only after verifying the password and `assertNotPurged`, without sending mail. `POST /auth/reset-password` sets `emailVerifiedAt`; `POST /auth/otp/verify` leaves `emailVerifiedAt` unchanged so an attacker-chosen password is never promoted.
3. **No silent OAuth auto-linking:** `completeOAuth` resolves an existing `(provider, providerAccountId)` link first (without consulting email). For unlinked identities, if `verifiedEmail === null` it returns `400`; if any Fincheck user already has that email (verified or unverified) it returns `409 OAUTH_ACCOUNT_EXISTS` with guidance to sign in and connect from Connected accounts; otherwise it creates a new user with `password: null`, `emailVerifiedAt: now`, and the link (mapping concurrent `P2002` create races to `409`). Authenticated linking (`POST /auth/oauth/:provider/link/callback`) no longer requires `verifiedEmail`, keeping the explicit recovery path working for accounts without `xms_edov`.
4. **Microsoft `id_token`-only claims & tenant pinning:** `MicrosoftOAuthAdapter` drops Graph `oidc/userinfo` and parses only `id_token` via `parseMicrosoftIdToken`. Per OpenID Connect Core 1.0 §3.1.3.7, direct TLS reception from the Microsoft token endpoint with client authentication substitutes for JWKS signature verification while still strictly validating `sub`, `aud`, `tid`, `iss === https://login.microsoftonline.com/${tid}/v2.0`, and `exp`. `verifiedEmail` is populated only when `email` is a non-empty string and `xms_edov === true`; `preferred_username`, `upn`, `unique_name`, and `email_verified` are never read. `OAUTH_MICROSOFT_TENANT` defaults to `consumers` (pinning `tid` to `9188040d-6c67-4c5b-b112-36a304b66dad`); `common` and `organizations` fail closed (provider disabled) unless `OAUTH_MICROSOFT_ALLOWED_TENANT_IDS` is non-empty.
   - **Entra ID vs personal Microsoft accounts (MSA):** Entra ID app registrations must configure `xms_edov` and `email` as optional ID-token claims. For personal Microsoft accounts, if `xms_edov` is not emitted, MSA users can still sign in through an existing link or connect Microsoft from Connected accounts, while new-account creation via Microsoft fails closed with `400`.
5. **Browser-bound OAuth nonce cookie:** both start endpoints generate a 32-byte random nonce, embed `sha256(nonce)` (`base64url`) as `state.nonceHash`, and set `fincheck_oauth_nonce` (`HttpOnly; SameSite=Lax; Path=/auth/oauth; Max-Age=600`, plus `Secure` when `req.secure`). Both callback endpoints verify the cookie hash in constant time before calling the provider's token exchange and always clear the cookie (`Max-Age=0`). The frontend sends `withCredentials: true` on the four OAuth calls. Deployment requires frontend and API to be same-site.

## Alternatives Considered

- **`citext` or expression unique index:** `citext` requires `CREATE EXTENSION` across shared dev/test schemas; expression indexes cause Prisma Migrate drift. A normalized `TEXT` column + `CHECK` constraint avoids both.
- **Grandfathering existing password users as verified:** rejected because pre-hijacked accounts created before this PR would remain usable with the attacker's password.
- **Auto-linking when both sides are verified:** rejected because any IdP email-claim bug (H1) becomes an immediate full account takeover.
- **`sessionStorage` nonce:** readable by XSS and inconsistent with cookie-based auth hardening in PR 1.2.

## Consequences

- Pre-hijacking, Microsoft nOAuth/tenant-confusion takeovers, email case-splitting, and OAuth login CSRF are eliminated.
- Existing password users are signed out once on deploy and verify their inbox on next password sign-in; existing OAuth-linked and email-OTP users are unaffected.
- Frontend and API must be deployed on the same site (same registrable domain) so `SameSite=Lax` nonce cookies are sent on OAuth start/callback requests.
