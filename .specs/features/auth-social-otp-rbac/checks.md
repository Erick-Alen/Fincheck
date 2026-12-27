# Social OAuth, Email OTP, and RBAC checks

Profile: light
Plan: `.specs/features/auth-social-otp-rbac/plan.md`

8 checks in 4 slices · 3 one-way doors · 0 open, of which 0 block

## Checks

### S1 - Extensible OAuth 2.0 (Google & Microsoft) with PKCE and verified-email linking · 8 files · 25 KB · ~6k

**C1** - Call `GET /auth/providers` and `GET /auth/oauth/:provider/start` for `google`, `microsoft`, an unconfigured provider, and an unknown provider. Assert `200` with PKCE `code_challenge_method=S256` and signed `state`, `503` for unconfigured, and `400` for unknown. (AC 1, Door 1)
Proof: `npm --prefix api test -- auth.social-otp-rbac.spec.ts -t "discovers configured OAuth providers and issues PKCE authorization URLs"`

**C2** - Complete `POST /auth/oauth/:provider/callback` for Google (new user) and Microsoft (linking to existing verified user), plus tampered `state` (`400`), unverified email (`400`), and `POST /auth/signin` against an OAuth-only user (`401`). Assert `OAuthAccount` rows, `defaultCategories`, `password: null`, and cascade deletion. (AC 2, AC 3, Door 1, Door 2)
Proof: `npm --prefix api test -- auth.social-otp-rbac.spec.ts -t "completes Google and Microsoft OAuth callbacks, links verified emails, and rejects invalid states"`

### S2 - Passwordless Email OTP login · 4 files · 14 KB · ~3k

**C3** - Call `POST /auth/otp/request` for registered and unknown emails. Assert identical `200`, SHA-256 hashed `EmailOtpCode`, prior OTP invalidation, and `PasswordResetMailer` invocation. (AC 4)
Proof: `npm --prefix api test -- auth.social-otp-rbac.spec.ts -t "issues hashed 6-digit email OTPs without enumerating unknown emails"`

**C4** - Call `POST /auth/otp/verify` with valid code (`200` + `accessToken`), replay (`400`), 5 wrong attempts lock (`400`), and expired code (`400`). (AC 5)
Proof: `npm --prefix api test -- auth.social-otp-rbac.spec.ts -t "verifies email OTPs and blocks replay, lockouts, and expiry"`

### S3 - Role-Based Access Control · 5 files · 12 KB · ~3k

**C5** - Call `GET /users/admin/summary` unauthenticated (`401`), with a `USER` token (`403`), and with an `ADMIN` token (`200` with `usersCount`), plus verify demoting an `ADMIN` to `USER` in PostgreSQL takes effect immediately on the existing token (`403`). (AC 6, Door 3)
Proof: `npm --prefix api test -- auth.social-otp-rbac.spec.ts -t "enforces RBAC roles on protected routes against live database roles"`

### S4 - Frontend Social Login and Email OTP UI · 5 files · 18 KB · ~4k

**C6** - Render `/login` with configured Google and Microsoft providers, assert both social buttons render and clicking Google calls `GET /auth/oauth/google/start`, and mount `/oauth/callback/google?code=auth-code&state=signed-state` to assert `POST /auth/oauth/google/callback` signs the user in to `/`. (AC 7)
Proof: `npm --prefix frontend test -- SocialOtpAuth.test.tsx -t "initiates OAuth login and completes the OAuth callback flow"`

**C7** - On `/login`, switch to **Sign in with email code**, submit email (`POST /auth/otp/request`), enter the 6-digit code (`POST /auth/otp/verify`), and assert sign-in completes to `/`. (AC 8)
Proof: `npm --prefix frontend test -- SocialOtpAuth.test.tsx -t "completes passwordless email OTP sign-in from the login page"`

**C8** - On `/login` when `GET /auth/providers` returns `oauth: []`, assert social provider buttons are omitted while password and email OTP sign-in remain available. (AC 7)
Proof: `npm --prefix frontend test -- SocialOtpAuth.test.tsx -t "hides unconfigured social providers on login"`

## Coverage

| Set (size) | Member -> proof | Unproven |
| --- | --- | --- |
| `GET /auth/providers` statuses (1) | `200` C1, C6, C8 | - |
| `GET /auth/oauth/:provider/start` statuses (3) | `200` C1 · `400` C1 · `503` C1 | - |
| `POST /auth/oauth/:provider/callback` statuses (3) | `200` C2, C6 · `400` C2 · `503` C2 | - |
| `POST /auth/otp/request` statuses (4) | `200` C3, C7 · `400` C3 · `429` C3 · `503` C3 | - |
| `POST /auth/otp/verify` statuses (3) | `200` C4, C7 · `400` C4 · `429` C4 | - |
| `GET /users/admin/summary` statuses (3) | `200` C5 · `401` C5 · `403` C5 | - |
| Landing doors (3) | `OAuthProviderAdapter` registry C1, C2 · `oauth_accounts` identity table C2 · `UserRole` + `RolesGuard` C5 | - |
| Relations constraints (2) | `OAuthAccount` cascade delete & unique `(provider, providerAccountId)` C2 · `EmailOtpCode` cascade delete & single active challenge C3 | - |

## Swept

- validation: C1, C2, C3, C4 (provider slug, signed PKCE state, verified email requirement, 6-digit OTP format)
- failure modes: C1, C2, C3, C4, C5 (unconfigured/unknown provider, tampered state, unverified email, expired/locked OTP, forbidden non-admin)
- idempotency: C2, C3, C4 (re-linking same `(provider, providerAccountId)` reuses user; replaying consumed OTP returns 400)
- authorization: C2, C3, C5 (`@SetPublic()` auth routes, `AuthGuard` live `role` load, `@Roles('ADMIN')` via global `RolesGuard`)
- concurrency: C4 (`FOR UPDATE` lock on `email_otp_codes` prevents concurrent double-consumption)
- data lifecycle: C2, C3, C4 (15-minute `expiresAt`, superseding prior OTPs, `ON DELETE CASCADE` on `oauth_accounts` and `email_otp_codes`)
- dependency failure: C2, C3 (`OAuthProviderAdapter` exchange failure returns `503`; `PasswordResetMailer` failure consumes OTP and returns `503`)
- state transitions: C2, C4, C5 (OAuth user creation/linking; OTP active -> 5 attempts -> consumed; live `ADMIN` -> `USER` demotion)
- observability: C2, C3, C4 (structured `oauth_login_completed`, `otp_requested`, `otp_verified`, `otp_rejected` without secrets or plaintext OTPs)

