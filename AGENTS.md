# Fincheck Engineering & Agent Guide

## Architecture Overview
- **Monorepo layout:** `api/` (NestJS 10 + Prisma + PostgreSQL) and `frontend/` (React 18 + Vite + Tailwind + TanStack Query).
- **Specifications & ADRs:** feature specs live under `.specs/features/<feature>/` (`plan.md`, `checks.md`, `verification.md`); architectural decisions live under `docs/adr/`.

## Critical Domain & Security Invariants
- **Auth & Sessions:** `AuthGuard` enforces `tokenVersion` and `passwordChangedAt` *before* checking `deletedAt` so revoked tokens always fail with `401`. Within the 30-day deletion grace period (`deletedAt !== null && scheduledPurgeAt > now`), `AuthGuard` permits read-only requests (`GET`, `HEAD`, `OPTIONS`) and rejects mutations with `403` (`ACCOUNT_PENDING_DELETION`). Password signups start with `emailVerifiedAt = null` and require `POST /auth/verify-email` (`email`, `code`, `password`) before `POST /auth/signin` issues a token (`403 EMAIL_NOT_VERIFIED` only after valid password). Every user email is stored normalized (`lower(btrim(email))`) and enforced by DB `CHECK`.
- **Refresh Tokens, CSRF & Password Hardening:** Access tokens expire in `ACCESS_TOKEN_TTL` (`15m`), carry `authTime`, and live only in JS memory (`tokenStore.ts`; never in `localStorage`/`sessionStorage`). Persistent sessions use opaque SHA-256-hashed `RefreshToken` rows rotated under `SELECT … FOR UPDATE` via `fincheck_refresh_token` (`HttpOnly; SameSite=Lax; Path=/auth; Secure` on TLS/prod). Replaying a rotated token revokes its `familyId` and increments `users.token_version` when `revokedCount > 0`. `POST /auth/refresh` and `POST /auth/signout` enforce `X-Fincheck-CSRF: 1` and `ALLOWED_ORIGINS` (`403 CSRF_CHECK_FAILED`) before DB access. `POST /users/me/password` revokes all prior refresh families, increments `tokenVersion`, sets `passwordChangedAt`, returns a fresh `{ message, accessToken }` + cookie, requires `authTime <= REAUTH_WINDOW_SECONDS` (`15m`, `403 REAUTH_REQUIRED`) when `password === null`, and enforces a per-user 5/15m failure bucket (`429`).
- **CSP:** API enforces `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` globally and a Swagger-scoped policy on `/docs*`. Frontend loads theme init via external `/theme-init.js` and enforces production `script-src 'self'` via `frontend/csp.ts`.
- **OAuth Identity & Linking:** public OAuth login never auto-links to a pre-existing account by email (`409 OAUTH_ACCOUNT_EXISTS`); linking happens only through `OAuthLinkController`. `OAuthLinkController` (`@Controller('auth/oauth')`) intentionally omits `@SetPublic()` so `AuthGuard` protects `link/start` and `link/callback`. Link `state` uses `kind: 'oauth_link_state'` bound to `userId`, and link callbacks use `/oauth/callback/:provider/link` (no query string) for Microsoft Entra ID compatibility. Both login and link OAuth flows bind `state.nonceHash` to an `HttpOnly; SameSite=Lax; Path=/auth/oauth` cookie (`fincheck_oauth_nonce`). Microsoft OAuth reads only `id_token`, requires `xms_edov === true` for `verifiedEmail`, and defaults `OAUTH_MICROSOFT_TENANT` to `consumers` (`common`/`organizations` require `OAUTH_MICROSOFT_ALLOWED_TENANT_IDS`).
- **Anti-Lockout:** `DELETE /users/me/connections/:provider` must run inside a transaction and reject `400` if `user.password === null` and no other `OAuthAccount` remains.
- **Append-only Audit Log:** `audit_logs` is enforced append-only at both the service layer (`AuditLogService` exposes only `record` and `listForUser`) and PostgreSQL (`trg_audit_logs_append_only` rejects direct `UPDATE`/`DELETE` while allowing `ON DELETE SET NULL` when a `users` row is purged). Raw emails, passwords, tokens, OTP/reset codes, and raw IPs must never be persisted (`ip_hash` uses keyed HMAC-SHA256; `metadata` is allowlisted and scrubbed). `GET /users/me/audit-logs` is caller-scoped, paginated, and accessible during the 30-day deletion grace period.
- **Fincheck Chat:** never infer missing transaction or account details (such as account type or color); always ask explicitly and require confirmation before mutations.

## Verification Commands
- **API integration tests (disposable schema `expense_chat_test`):**
  `TEST_DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' DATABASE_URL='postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test' npm --prefix api test`
- **API build:** `npm --prefix api run build`
- **Frontend unit/component tests:** `npm --prefix frontend test`
- **Frontend build:** `npm --prefix frontend run build`
- **Playwright E2E (fast):** `npm --prefix frontend run test:e2e`
- **Playwright E2E (slow-motion video recording for PR demos):** `npm --prefix frontend run test:e2e:record`
- **Idempotent demo seed:** `npm --prefix api run seed:demo -- <user-email>`
- **Local PostgreSQL via Docker:** `docker compose up -d && (cd api && npx prisma migrate deploy)`
