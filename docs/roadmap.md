# Fincheck Portfolio Roadmap & PR Matrix

This roadmap organizes Fincheck's evolution into small, reviewable Pull Requests with explicit complexity sizing, spec rigor, concrete agent/model allocation (based on active T3 Code providers to minimize token spend), and required PR evidence.

## Scope Priority
- **Active focus:** Wave 1 (Security Hardening, Sessions & Audit) and Wave 2 (Financial Product, Idempotent Imports & AI Evals) — fully executable and verifiable locally with Docker Compose.
- **Deferred for later review:** Wave 3 (Observability & Performance) and Wave 4 (Public Deploy & AWS IaC).

---

## Active Providers & Agent Allocation Rubric

Active providers in this workspace: **Antigravity** (`Gemini Carbon`, `Gemini Neon`, `Gemini Hydrogen`, `Claude Sonnet 5.5`, `Claude Opus 5.5`) and **Codex** (`GPT-6.1 Terra`, `GPT-6.2 Sol`, `GPT-6.3 Astra`).

| Size | Criteria | Spec / Skill | Primary Agent (Plan / Build) | Independent Verifier |
| --- | --- | --- | --- | --- |
| **S (Low)** | 0 one-way doors, isolated/mechanical change, low risk | Short checklist (no formal spec) | **Antigravity: Gemini Carbon (`low`)** or **Codex: GPT-6.1 Terra (`low`)** | None (CI + tests suffice) |
| **M (Medium)** | 1–2 one-way doors, 2–3 layers | `tlc-spec-lean` (`light`) + ADR if architectural | **Antigravity: Gemini Neon (`medium`)** or **Claude Sonnet 5.5 (`medium`)** | **Codex: GPT-6.1 Terra (`low`)** (cross-provider) |
| **L (High)** | 2+ one-way doors, auth/crypto/concurrency/LLM/IaC | `tlc-spec-lean` (`full`) + ADR + scoped `security-audit` | **Plan/Audit:** **Claude Opus 5.5 (`high`)** or **Codex: GPT-6.3 Astra (`high`)**<br>**Build:** **Gemini Neon (`medium`)** or **Claude Sonnet 5.5 (`medium`)** | **Codex: GPT-6.2 Sol (`medium`)** (cross-provider) |

### Token-Efficiency Guardrails
1. **One PR per row:** keep scope and context tight for fast iterative feedback.
2. **Fresh thread (or `/compact`) per PR:** avoid carrying merged feature history across PRs.
3. **Split expensive design from cheaper execution:** on **L** PRs, use `Claude Opus 5.5` / `GPT-6.3 Astra` only for the spec/ADR/security audit, then build from the locked spec with `Gemini Neon` / `Claude Sonnet 5.5`.
4. **Cross-provider verification:** pair an Antigravity builder with a Codex verifier (`GPT-6.1 Terra` / `GPT-6.2 Sol`) to catch blind spots without re-running heavy reasoning.
5. **On-demand video recording:** run `npm --prefix frontend run test:e2e:record` locally only for PRs with UI changes; CI runs fast `test:e2e` with video only on failure.

---

## Wave 1 — Security Hardening, Audit & API Contract (Active)

| PR | Deliverable | Size | Spec / Skill | Recommended Agent(s) | Required PR Evidence |
| --- | --- | --- | --- | --- | --- |
| **1.0** | **Baseline `security-audit`** (`auth/`, `main.ts`, `httpClient`, `transaction-chat`) — [report](security/2026-12-28-baseline-audit.md) | **M** | `security-audit` (Cloudflare skill, scoped) | **Antigravity: Claude Opus 5.5 (`medium`)** | Verified findings report prioritized by severity (no code edits) |
| **1.1** | **Edge hardening + OpenAPI + Healthchecks** (`helmet`, strict CORS via `ALLOWED_ORIGINS`, strict `ValidationPipe`, `@nestjs/throttler`, `trust proxy`, `/docs`, `/health`, `/ready`) — addresses `M2`, `L1` | **S** | Short checklist | **Antigravity: Gemini Carbon (`low`)** | `/docs` OpenAPI output, `curl -I` security headers, `429` rate-limit test |
| **1.1b** | **OAuth identity & signup hardening** (drop `preferred_username` fallback, require `xms_edov`, email verification + lower-case unique index, stop auto-link to unverified accounts, browser nonce on `state`) — addresses `H1`, `H2`, `M1` | **L** | `tlc-spec-lean` (`full`) + ADR + `security-audit` | **Plan:** Claude Opus 5.5 (`high`) · **Build:** Gemini Neon (`medium`) · **Verify:** Codex GPT-6.2 Sol (`medium`) | Hijack/CSRF regression tests + Microsoft `xms_edov` verification |
| **1.2** | **Refresh Token Rotation + Reuse Detection (`HttpOnly` cookie)** (move JWT out of `localStorage`; 15m in-memory access token; `setPassword` revokes family; CSP) — addresses `L3`, `M3`, `L1` | **L** | `tlc-spec-lean` (`full`) + ADR-0004 + `security-audit` | **Plan:** Claude Opus 5.5 (`high`) · **Build:** Gemini Neon (`medium`) · **Verify:** Codex GPT-6.2 Sol (`medium`) | Rotation & theft-reuse revocation tests + local `test:e2e:record` video |
| **1.3** | **Append-only Audit Log (`audit_logs`)** (immutable trail without PII/secrets for auth, OAuth, export, deletion, and financial mutations) | **M** | `tlc-spec-lean` (`light`) + ADR-0005 | **Build:** Antigravity Gemini Neon (`medium`) · **Verify:** Codex GPT-6.1 Terra (`low`) | `audit_logs` query snapshot + secret/PII redaction test |
| **1.4** | **Transcription & Chat DoS + Quota Hardening** (quota before `decodeAndValidatePcm16k`, global concurrency semaphore + timeout, quota on all `prepare` paths, `L5` unlink row lock, `L7` update amount check) — addresses `M4`, `L5`, `L6`, `L7` | **M** | `tlc-spec-lean` (`light`) | **Build:** Antigravity Gemini Neon (`medium`) · **Verify:** Codex GPT-6.1 Terra (`low`) | Concurrency/timeout tests + `chat-combinations` / `chat-transcription` suite |
| **1.5** | **SMTP Mailer Hardening** (STARTTLS / `nodemailer` on port 587, refuse `local-outbox` in production, `0600` file mode, queued mail for neutral `signup`/`forgot` timing) — addresses `M5`, `L2`, `L4` | **S** | Short checklist | **Antigravity: Gemini Carbon (`low`)** | TLS handshake test + production startup guard test |

---

## Wave 2 — Financial Product & AI Engineering (Active)

| PR | Deliverable | Size | Spec / Skill | Recommended Agent(s) | Required PR Evidence |
| --- | --- | --- | --- | --- | --- |
| **2.1** | **12-month idempotent seed + Historical Analytics Dashboard** (monthly/yearly cashflow, category breakdown, budgets & overspend alerts) | **M** | `tlc-spec-lean` (`light`) | **Build:** Antigravity Claude Sonnet 5.5 (`medium`) or Gemini Neon (`medium`) · **Verify:** Codex GPT-6.1 Terra (`low`) | SQL aggregation tests + 12-month dashboard screenshots/video |
| **2.2** | **Idempotent OFX/CSV Statement Import + BullMQ/Redis** (FITID/hash deduplication, async worker queue, batch review UI + AI categorization) | **L** | `tlc-spec-lean` (`full`) + ADR-0011 | **Plan:** Codex GPT-6.3 Astra (`high`) · **Build:** Antigravity Gemini Neon (`medium`) · **Verify:** Codex GPT-6.2 Sol (`medium`) | Re-import idempotency proof (0 duplicates) + upload-to-review video |
| **2.3** | **Proactive AI Copilot + SSE Streaming + CI AI Evals** (persisted chat history, proactive insights from Analytics, golden dataset evals in CI) | **L** | `tlc-spec-lean` (`full`) + ADR-0007 + `security-audit` (LLM) | **Plan/Evals:** Claude Opus 5.5 (`high`) · **Build:** Gemini Neon (`medium`) · **Verify:** Codex GPT-6.2 Sol (`medium`) | AI Evals scorecard (accuracy, zero ungrounded inference, p95 latency) |

---

## Wave 3 — Observability & Performance (Deferred for Future Review)

| PR | Deliverable | Size | Spec / Skill | Recommended Agent(s) | Required PR Evidence |
| --- | --- | --- | --- | --- | --- |
| **3.1** | **OpenTelemetry end-to-end + `traceId`-correlated structured logs** (HTTP → NestJS → Prisma → LLM GenAI conventions) | **M** | `tlc-spec-lean` (`light`) + ADR-0008 | **Build:** Codex GPT-6.2 Sol (`medium`) · **Verify:** Antigravity Gemini Carbon (`low`) | Trace screenshot (Jaeger/Tempo local) + correlated JSON log sample |
| **3.2** | **Cursor-based pagination + Redis cache + `k6` load benchmark** | **M** | `tlc-spec-lean` (`light`) + `benchmark-checklist` | **Build:** Antigravity Gemini Neon (`medium`) · **Verify:** Codex GPT-6.1 Terra (`low`) | `k6` before/after report (RPS, p95/p99, error rate) |

---

## Wave 4 — Public Deploy & AWS IaC (Deferred for Future Review)

| PR | Deliverable | Size | Spec / Skill | Recommended Agent(s) | Required PR Evidence |
| --- | --- | --- | --- | --- | --- |
| **4.1** | **Public Deploy + 1-Click Demo Account** (live URL + resettable 12-month demo account) | **S** | Short checklist | **Antigravity: Gemini Carbon (`low`)** | Live URL + smoke test against production |
| **4.2** | **AWS CDK (`infra/`) + C4 Diagram + FinOps Estimate** (CloudFront/S3, ECS/App Runner, private RDS, Secrets Manager, WAF) | **L** | `aws-cdk` + `tlc-spec-lean` (`light`) + ADR-0009 | **Plan:** Claude Opus 5.5 (`medium`) · **Build:** Gemini Neon (`medium`) · **Verify:** Codex GPT-6.2 Sol (`medium`) | `cdk synth`/`cdk diff` output, C4 diagram, monthly cost table |
