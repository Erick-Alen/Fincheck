# ADR-0009: SMTP Mailer Hardening, Production Outbox Guard, and Timing-Neutral Dispatch (PR 1.5)

- **Status:** Accepted
- **Date:** 2026-12-31
- **Related Findings:** `M5`, `L2`, `L4` in [Baseline Security Audit](../security/2026-12-28-baseline-audit.md)

## Context

The PR 1.0 baseline security audit identified three findings in Fincheck's transactional authentication mailer (`api/src/modules/auth/password-reset.mailer.ts`) and recovery/OTP dispatch flows (`api/src/modules/auth/auth.service.ts`):

1. **M5 (Cleartext SMTP credentials & codes on port 587):** The custom raw-socket `SmtpPasswordResetMailer` opened a plain TCP socket whenever `secure` was `false` (the default on submission port `587`) and never negotiated `STARTTLS` before sending `AUTH LOGIN` credentials and 6-digit verification/recovery/deletion codes.
2. **L4 (`local-outbox` silent default & world-readable `/tmp` permissions):** When `PASSWORD_RESET_MAILER` was unset, the API silently defaulted to writing plaintext codes to `/tmp/fincheck-password-reset-outbox.jsonl` using default `umask` (`0644`), readable by other local users and unsafe if accidentally left enabled in production.
3. **L2 (SMTP round-trip timing side-channel on auth mail endpoints):** Live SMTP round-trips during `signup`, `forgotPassword`, and `requestEmailOtp` exposed network-latency differences between matched and unmatched accounts.

## Decision

1. **Replace raw-socket SMTP client with `nodemailer` + mandatory STARTTLS/TLS (`M5`):**
   - `SmtpPasswordResetMailer` (also exported as `NodemailerSmtpPasswordResetMailer`) uses `nodemailer.createTransport(...)` behind the existing `PasswordResetMailer` abstract class so all integration test doubles continue working unchanged.
   - Port `465` (or `PASSWORD_RESET_SMTP_SECURE=true`) uses implicit TLS (`secure: true`); port `587` (and other submission ports) enforces `STARTTLS` before authentication (`secure: false`, `requireTLS: true` unless explicitly overridden via `PASSWORD_RESET_SMTP_REQUIRE_TLS=false` for local test harnesses).
   - Certificate verification is enforced (`tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true }`) alongside explicit `connectionTimeout`, `greetingTimeout`, and `socketTimeout` (`PASSWORD_RESET_SMTP_TIMEOUT_MS`, default `10000` ms).
2. **Production startup guard & `0600` outbox file permissions (`L4`):**
   - `configuredPasswordResetMailer` throws an explicit startup configuration error whenever `NODE_ENV === 'production'` and `PASSWORD_RESET_MAILER` resolves to `local-outbox` (whether explicitly configured or via missing-env fallback), or when `PASSWORD_RESET_MAILER=smtp` lacks valid `PASSWORD_RESET_SMTP_HOST` / `PASSWORD_RESET_SMTP_PORT`.
   - `LocalOutboxPasswordResetMailer` writes outbox entries with mode `0o600` and enforces `chmod(outboxPath, 0o600)` on every write so pre-existing files with looser permissions are tightened immediately.
3. **Non-blocking production SMTP dispatch & uniform response timing floor (`L2`):**
   - In production (or when `PASSWORD_RESET_SMTP_ASYNC=true`), `SmtpPasswordResetMailer` dispatches `transporter.sendMail(...)` asynchronously via `setImmediate` and logs delivery failures (`smtp_async_delivery_failed`) without leaking recipient emails or plaintext codes.
   - `AuthService.signup`, `AuthService.forgotPassword`, and `AuthService.requestEmailOtp` apply a configurable response timing floor (`AUTH_MAIL_TIMING_FLOOR_MS`, default `150` ms outside `NODE_ENV=test`) across both matched and unmatched paths, equalizing response latency while preserving deterministic `await this.mailer.sendResetCode(...)` semantics for synchronous test doubles and non-queued error handling.

## Consequences

- SMTP credentials and 6-digit authentication/recovery/deletion codes are never transmitted over unencrypted TCP on port `587`.
- Misconfigured production deployments fail fast at startup rather than silently writing verification codes to `/tmp`.
- Local development outbox files are restricted to owner read/write (`0600`).
- Production `signup`, `forgot-password`, and `otp/request` responses no longer block on live upstream SMTP handshakes or leak user existence via SMTP network latency.
