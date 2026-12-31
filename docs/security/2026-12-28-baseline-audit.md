

I've finished the read-only audit of the five surfaces and changed no files. The worst problem is that social sign-in attaches a Google or Microsoft login to any existing account with the same email, so an outsider can take over or share an account. All findings come from reading the code. I ran no exploits, so finding H1 needs one check against the live Microsoft setup.

# Fincheck PR 1.0: Baseline security audit (scoped)

**Scope:** [main.ts](/home/erick/dev/jstack/Fincheck/api/src/main.ts), `api/src/modules/auth/`, `api/src/modules/users/`, `api/src/modules/transaction-chat/`, [httpClient.ts](/home/erick/dev/jstack/Fincheck/frontend/src/app/services/httpClient.ts), [AuthContext.tsx](/home/erick/dev/jstack/Fincheck/frontend/src/app/context/AuthContext.tsx). To check the sign-in flow I also read the frontend OAuth callback page, [app.module.ts](/home/erick/dev/jstack/Fincheck/api/src/app.module.ts), [env.ts](/home/erick/dev/jstack/Fincheck/api/src/shared/config/env.ts) and the Prisma `User` model.

**Method:** I traced each source path by hand. Severity is how bad the impact is; certainty is noted separately.

## Critical
None confirmed. H1 becomes Critical if the Microsoft check below shows the email claim is not verified.

## High

> **Remediation status:**
> - `H1`, `H2`, and `M1` remediated in PR 1.1b (see [ADR-0004](../adr/0004-oauth-identity-and-signup-hardening.md) and `.specs/features/oauth-identity-signup-hardening/plan.md`).
> - `L1` (edge/CORS/validation/Helmet) remediated in PR 1.1 (see [ADR-0005](../adr/0005-api-edge-hardening-openapi-and-healthchecks.md)) and completed for cookie-scoped CSRF in PR 1.2.
> - `L3` and `M3` remediated in PR 1.2 (see [ADR-0006](../adr/0006-refresh-token-rotation-and-csp.md) and `.specs/features/refresh-token-rotation-csp/plan.md`).
> - Persistent append-only audit trail (`audit_logs`) implemented in PR 1.3 (see [ADR-0007](../adr/0007-append-only-audit-log.md) and `.specs/features/audit-log/plan.md`).
> - `M4`, `L5`, `L6`, and `L7` remediated in PR 1.4 (see [ADR-0008](../adr/0008-chat-audio-dos-and-quota-hardening.md) and `.specs/features/chat-audio-dos-hardening/plan.md`).
> - `M5`, `L2`, and `L4` remediated in PR 1.5 (see [ADR-0009](../adr/0009-smtp-mailer-hardening.md)).

**H1. A Microsoft sign-in can take over an existing account through an untrusted email claim**
- **Code:**
  - [oauth.providers.ts:125](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/oauth.providers.ts:125): `MicrosoftOAuthAdapter` uses tenant `'common'` by default.
  - [oauth.providers.ts:191-194](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/oauth.providers.ts:191): the email falls back to `preferred_username`, and `emailVerified` becomes `Boolean(email)` when no explicit claim exists. Microsoft usually sends no `email_verified` claim.
  - [auth.service.ts:525-537](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.service.ts:525): `AuthService.completeOAuth` matches an existing user by email (case-insensitive), creates the `OAuthAccount` link and signs a token for that user.
- **Attack:** an attacker controls a Microsoft identity (any tenant under `common`, or a personal account) whose email or `preferred_username` equals the victim's Fincheck email. They sign in with Microsoft and get the victim's access token. Microsoft documents `preferred_username` as mutable and not for authorization.
- **To confirm:** check whether the app registration emits unverified-domain email claims (`removeUnverifiedEmailClaim`, `xms_edov`) and whether it is multi-tenant. If unverified claims are emitted, this is Critical.
- **Fix:**
  - Never use `preferred_username` for identity.
  - Treat Microsoft email as verified only when `xms_edov === true`.
  - Pin `OAUTH_MICROSOFT_TENANT` to specific tenants.
  - Stop auto-linking to existing accounts. Instead, require the user to sign in with the existing method and then link from `/auth/oauth/:provider/link/start`.

**H2. Accounts can be hijacked before the victim signs up, because signup never verifies email and OAuth auto-links**
- **Code:**
  - [auth.service.ts:118-143](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.service.ts:118): `AuthService.signup` creates a password account for any email without proof of ownership.
  - [auth.service.ts:525-537](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.service.ts:525): `completeOAuth` then attaches the victim's verified Google or Microsoft identity to that account. The attacker's password still works and `tokenVersion` is not changed.
  - Email case adds to this. `signup` and `signin` use an exact, case-sensitive `findUnique` against `email String @unique`. The OTP, reset and OAuth paths use case-insensitive `findFirst` ([auth.service.ts:150](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.service.ts:150), [:584](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.service.ts:584), [:525](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.service.ts:525)). So `Victim@x.com` and `victim@x.com` can both exist, and which row gets matched is not defined.
- **Attack:** the attacker signs up `victim@x.com` with their own password. Later the victim clicks "Sign in with Google", lands in the attacker-owned account and records financial data. The attacker reads it with their password.
- **Fix:**
  - Add `emailVerifiedAt` and require an emailed code before an account counts as verified.
  - Normalize email (`trim().toLowerCase()`) everywhere, with a migration and a unique index on `lower(email)`.
  - Never auto-link to an unverified account. If you must, clear `password` and increment `tokenVersion` in the same transaction.

## Medium

**M1. OAuth login CSRF: `state` is not tied to the browser**
- **Code:**
  - [auth.service.ts:323-331](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.service.ts:323): the `state` JWT is self-contained, and [auth.service.ts:478-484](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.service.ts:478) only checks its signature, kind, provider and redirect.
  - [OAuthCallback/index.tsx:63-68](/home/erick/dev/jstack/Fincheck/frontend/src/view/pages/OAuthCallback/index.tsx:63) posts whatever `code` and `state` are in the URL. `signIn()` then overwrites any existing token.
- **Attack:** the attacker starts the flow with their own Google account, captures `/oauth/callback/google?code=…&state=…`, and gets the victim to open it. The victim is silently signed into the attacker's account and enters data there.
- **Fix:** on start, store a random nonce in `sessionStorage` (or an HttpOnly cookie after PR 1.2) and put its hash in the state JWT. On callback, reject the request if the nonce is missing or different.

**M2. Rate limiting is easy to bypass, and password sign-in has none**
- **Code:**
  - [auth.controller.ts:15-19](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.controller.ts:15) and [users.controller.ts:10-14](/home/erick/dev/jstack/Fincheck/api/src/modules/users/users.controller.ts:10): `extractClientIp` trusts a client-supplied `X-Forwarded-For`, and no `trust proxy` setting exists.
  - The buckets live in process memory (`AuthService.forgotBuckets` and others, [auth.service.ts:78-81](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.service.ts:78)).
  - `POST /auth/signin` ([auth.service.ts:101-116](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.service.ts:101)) has no limit at all.
  - [main.ts](/home/erick/dev/jstack/Fincheck/api/src/main.ts) installs no global throttler.
- **Attack:**
  - Unlimited password guessing or credential stuffing against `/auth/signin`.
  - A fake `X-Forwarded-For` defeats the IP buckets.
  - The attacker can exhaust a victim's email bucket (5 per 15 min) to block that victim's reset and OTP. Reactivation shares `otpVerifyBuckets`.
- **Fix:** use `@nestjs/throttler` with a shared store, only honour `X-Forwarded-For` behind a configured `trust proxy`, and limit signin per account and per IP with backoff.

**M3. Changing the password does not end other sessions**
- **Code:** [users.service.ts:380-384](/home/erick/dev/jstack/Fincheck/api/src/modules/users/users.service.ts:380). `UsersService.setPassword` updates `password` only. Compare `resetPassword` at [auth.service.ts:258-265](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.service.ts:258), which increments `tokenVersion` and sets `passwordChangedAt`. Also, when `password === null`, any bearer token can set the first password without proving who they are.
- **Attack:** a stolen token (for example from XSS, see L3) stays valid for 24 hours after the victim changes their password. On a social-only account the thief can also add a lasting password.
- **Fix:** increment `tokenVersion`, set `passwordChangedAt` and return a fresh token. For first-time password setup, require an emailed code or a recent sign-in, and rate-limit `currentPassword` checks.

**M4. The transcription endpoint runs an audio decoder for every request before any per-user limit**
- **Code:**
  - [chat-transcription.service.ts:137](/home/erick/dev/jstack/Fincheck/api/src/modules/transaction-chat/chat-transcription.service.ts:137): `decodeAndValidatePcm16k` runs before `acquireUserSlot` at [line 144](/home/erick/dev/jstack/Fincheck/api/src/modules/transaction-chat/chat-transcription.service.ts:144).
  - [audio-clip.ts:57-68](/home/erick/dev/jstack/Fincheck/api/src/modules/transaction-chat/audio-clip.ts:57): `runDecoder` starts `gst-launch-1.0 decodebin` (falling back to `ffmpeg`) with no time limit and no cap on how many run at once. The 20-second timeout covers only the transcriber step.
  - multer buffers up to 5 MiB in memory per request ([line 31-34](/home/erick/dev/jstack/Fincheck/api/src/modules/transaction-chat/chat-transcription.service.ts:31)).
- **Attack:** anyone can sign up, then send many parallel uploads of up to 5 MiB to `POST /transaction-chat/transcriptions`. That exhausts CPU, processes and memory. `decodebin` also exposes a large media-parsing surface to user files.
- **Fix:** take the per-user slot and quota before parsing the upload and before decoding. Add a global semaphore and a wall-clock kill for the decoder. Run the decoder with resource limits (`ulimit`, cgroup, no network), and limit `decodebin` to the WebM and MP4 demuxers.

**M5. The SMTP mailer sends credentials and codes in clear text on port 587**
- **Code:**
  - [password-reset.mailer.ts:54-56](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/password-reset.mailer.ts:54): when `secure` is false, it uses a plain `net` connection.
  - `secure` is true only for port 465 or `PASSWORD_RESET_SMTP_SECURE=true` ([:184](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/password-reset.mailer.ts:184)).
  - The default port is 587 and STARTTLS is never sent, yet `AUTH LOGIN` sends the base64 username and password ([:122-126](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/password-reset.mailer.ts:122)).
- **Attack:** anyone on the network path reads the SMTP credentials and every reset, OTP and deletion code.
- **Fix:** do STARTTLS with certificate checking before `AUTH`, refuse `AUTH` over plain text, or use a maintained mail library.

## Low

- **L1. CORS allows every origin and validation does not strip unknown fields.** [main.ts:7-10](/home/erick/dev/jstack/Fincheck/api/src/main.ts:7) sets `origin: '*'` and a `ValidationPipe()` without `whitelist` or `forbidNonWhitelisted`. There is no `helmet` and no body-size or error-shape hardening. The impact is limited today because auth uses a bearer header, not cookies. This becomes blocking for PR 1.2: cookie credentials need an exact origin allowlist with `credentials: true`.
- **L2. Users can be identified by email.** `signup` returns `409 Email already in use` ([auth.service.ts:124-126](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.service.ts:124)). `forgotPassword` and `requestEmailOtp` mail synchronously and return `503` only for existing users when sending fails ([:181-194](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.service.ts:181), [:615-628](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.service.ts:615)). That gives a timing and status signal despite the neutral messages. Fix: send mail from a queue and always return 200.
- **L3. The token sits in `localStorage` with a 24-hour life and no CSP.** [AuthContext.tsx:48](/home/erick/dev/jstack/Fincheck/frontend/src/app/context/AuthContext.tsx:48) and [httpClient.ts:19](/home/erick/dev/jstack/Fincheck/frontend/src/app/services/httpClient.ts:19); `expiresIn: '1d'` in [auth.module.ts:14](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.module.ts:14). I found no `dangerouslySetInnerHTML` or `innerHTML`, so there is no confirmed XSS. Any future XSS would steal a bearer token valid for a day. `signOut` only clears the browser and never revokes the token on the server. The inline theme script in [index.html](/home/erick/dev/jstack/Fincheck/frontend/index.html) will need a CSP hash. This is the target of PR 1.2.
- **L4. The local-outbox mailer is the silent default.** [password-reset.mailer.ts:164-167](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/password-reset.mailer.ts:164): if `PASSWORD_RESET_MAILER` is unset, plain-text codes go to `/tmp/fincheck-password-reset-outbox.jsonl`, readable by other local users under umask 022. Fix: refuse to start when `NODE_ENV=production` and the mailer is `local-outbox`, and write the file with mode `0600`.
- **L5. Two parallel unlinks can remove every sign-in method.** [users.service.ts:322-349](/home/erick/dev/jstack/Fincheck/api/src/modules/users/users.service.ts:322): `UsersService.unlinkOAuthProvider` reads `oAuthAccount` rows without locking under READ COMMITTED. A password-less user who sends `DELETE …/google` and `DELETE …/microsoft` at the same time can lose both. Email OTP still lets them recover. Fix: `SELECT … FOR UPDATE` on the user row, or a serializable transaction.
- **L6. Chat proposals can be created without limit.** The draft-only and `queuedStep` paths in `TransactionChatService.prepare` ([transaction-chat.service.ts:137-150](/home/erick/dev/jstack/Fincheck/api/src/modules/transaction-chat/transaction-chat.service.ts:137), [:190](/home/erick/dev/jstack/Fincheck/api/src/modules/transaction-chat/transaction-chat.service.ts:190)) skip `consumeQuota`. They create `expenseChatProposal` rows, three per account-type choice ([chat-actions.service.ts:191-196](/home/erick/dev/jstack/Fincheck/api/src/modules/transaction-chat/chat-actions.service.ts:191)). Rows are cleaned up after 15 minutes. Fix: apply the quota to every `prepare` call.
- **L7. Chat update amounts come from the model unchecked.** For a single `update_transaction`, `intent` is passed to `ChatActionsService.prepare` untouched ([transaction-chat.service.ts:272-275](/home/erick/dev/jstack/Fincheck/api/src/modules/transaction-chat/transaction-chat.service.ts:272)). The new `amountCents` and `targetAmountCents` ([chat-actions.service.ts:269](/home/erick/dev/jstack/Fincheck/api/src/modules/transaction-chat/chat-actions.service.ts:269), [:318](/home/erick/dev/jstack/Fincheck/api/src/modules/transaction-chat/chat-actions.service.ts:318)) are never checked against the user's message with `statedAmountCents`, unlike the create path ([:249-254](/home/erick/dev/jstack/Fincheck/api/src/modules/transaction-chat/transaction-chat.service.ts:249)). The impact is limited to the user's own data and the confirmation preview shows the value. It still breaks the AGENTS.md rule "never infer missing details".

## Informational (checked and sound)

- **Guards:**
  - `AuthGuard` checks `tokenVersion` and `passwordChangedAt` before `deletedAt` ([auth.guard.ts:64-94](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.guard.ts:64)). During the deletion grace period it allows read-only methods plus `POST /users/me/reactivate`, as AGENTS.md says.
  - The role comes from the database, not the JWT ([:98](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.guard.ts:98)).
  - `RolesGuard` refuses requests when no role is present.
  - One legacy edge: tokens without `tokenVersion` pass while the user's `tokenVersion` is 0 ([:64-67](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.guard.ts:64)).
- **OAuth linking:**
  - `OAuthLinkController` correctly has no `@SetPublic()`.
  - The link state is bound to `kind: 'oauth_link_state'` and to `userId` ([auth.service.ts:384-391](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.service.ts:384)), and PKCE uses S256.
  - The redirect URI only has to be http or https ([:298-306](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/auth.service.ts:298)). The identity provider's registered-URI check is the real control.
- **Anti-lockout:** the unlink logic runs in a transaction and matches the invariant, apart from the race in L5.
- **OTP, reset and deletion codes:** codes come from `crypto.randomInt`. They are stored as SHA-256 hashes, compared in constant time, locked with `FOR UPDATE`, limited to 5 attempts and expire after 15 minutes.
- **Chat and LLM:**
  - No other user's data reaches the prompt.
  - Model output is checked against a JSON schema.
  - Every record ID is resolved server-side from queries scoped to the user.
  - Mutations need `confirm` with `user_id` checked under `FOR UPDATE`, a before/after comparison and re-locking of referenced rows.
  - Account type and colour are matched against the message text ([account-intent.ts:39-55](/home/erick/dev/jstack/Fincheck/api/src/modules/transaction-chat/account-intent.ts:39)).
  - Prompt injection can only affect the user's own records and still needs explicit confirmation. No finding.
- **Export:** scoped to `userId` and returns no password, `tokenVersion` or codes.
- **SMTP header injection:** blocked by `sanitizeHeader` ([password-reset.mailer.ts:114](/home/erick/dev/jstack/Fincheck/api/src/modules/auth/password-reset.mailer.ts:114)).
- **Error rendering:** the OAuth error text is rendered as escaped React text.

## Mapping to Wave 1

| Finding | Goes to |
|---|---|
| M2, L1 | **1.1** Edge hardening: helmet, `ALLOWED_ORIGINS`, strict `ValidationPipe` (whitelist + forbidNonWhitelisted), `@nestjs/throttler` with a shared store plus a signin limit, `trust proxy` |
| L3, M3, L1 (cookie CORS) | **1.2** Refresh-token rotation: move the token to an HttpOnly cookie, add CSRF defence and SameSite, credentialed CORS allowlist, server-side revocation on sign-out, `setPassword` revokes the token family, CSP |
| H1, H2, M3 | **1.3** Audit log: record `oauth_login_completed` with `linkedExisting`, link and unlink, password set or change, reactivation, export (no PII or codes) |
| **New 1.4** (High, before 1.2) | Fix OAuth identity linking: drop the `preferred_username` fallback, require `xms_edov`, pin the tenant (H1); add email verification, lower-case unique email, and no auto-link to unverified accounts (H2); bind OAuth state to the browser (M1) |
| **New 1.5** (Medium) | Harden transcription: quota before decode, global concurrency cap, decoder timeout and sandbox (M4); quota on every chat `prepare` (L6) |
| **New 1.6** (Medium/Low) | Harden the mailer: STARTTLS or a maintained library (M5), refuse the outbox in production (L4), mail via queue for neutral responses (L2) |
| Backlog | L5 unlink race (row lock); L7 check update amounts against the message (chat invariant) |