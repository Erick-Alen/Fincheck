# Fincheck Portfolio Roadmap & PR Matrix

This roadmap organizes Fincheck's evolution into small, reviewable Pull Requests with explicit complexity sizing, spec rigor, model/effort allocation (to minimize token usage), and required PR evidence.

## Scope Priority
- **Active focus:** Wave 1 (Security Hardening, Sessions & Audit) and Wave 2 (Financial Product, Idempotent Imports & AI Evals) — fully executable and verifiable locally with Docker Compose.
- **Deferred for later review:** Wave 3 (Observability & Performance) and Wave 4 (Public Deploy & AWS IaC).

---

## Complexity & Token-Efficiency Rubric

| Size | Criteria | Spec / Skill | Recommended Model & Effort | Independent Verifier |
| --- | --- | --- | --- | --- |
| **S (Low)** | 0 one-way doors, isolated/mechanical change, low risk | Short checklist (no formal spec) | Lightweight / Fast (`Low`) | No (CI + tests suffice) |
| **M (Medium)** | 1–2 one-way doors, 2–3 layers | `tlc-spec-lean` (`light`) + ADR if architectural | Balanced (`Medium`) | Yes (focused on checks) |
| **L (High)** | 2+ one-way doors, auth/crypto/concurrency/LLM/IaC | `tlc-spec-lean` (`full`) + ADR + scoped `security-audit` | Strong (`Medium/High`) for design; Balanced for build | Yes (required) |

### Token-Efficiency Guardrails
1. **One PR per row:** keep scope and context tight for fast iterative feedback.
2. **Fresh thread (or `/compact`) per PR:** avoid carrying merged feature history across PRs.
3. **Scoped `security-audit`:** run baseline once in PR 1.0, then only on high-risk modules (PR 1.2 and PR 2.3).
4. **On-demand video recording:** run `npm --prefix frontend run test:e2e:record` locally only for PRs with UI changes; CI runs fast `test:e2e` with video only on failure.

---

## Wave 1 — Security Hardening, Audit & API Contract (Active)

| PR | Deliverable | Size | Spec / Skill | Model & Effort | Required PR Evidence |
| --- | --- | --- | --- | --- | --- |
| **1.0** | **Baseline `security-audit`** (`auth/`, `main.ts`, `httpClient`, `transaction-chat`) | **M** | `security-audit` (Cloudflare skill, scoped) | Strong (`Medium`) | Verified findings report prioritized by severity (no code edits) |
| **1.1** | **Edge hardening + OpenAPI + Healthchecks** (`helmet`, strict CORS via `ALLOWED_ORIGINS`, strict `ValidationPipe`, `@nestjs/throttler`, `/docs`, `/health`, `/ready`) | **S** | Short checklist | Fast (`Low`) | `/docs` OpenAPI output, `curl -I` security headers, `429` rate-limit test |
| **1.2** | **Refresh Token Rotation + Reuse Detection (`HttpOnly` cookie)** (move JWT out of `localStorage`; 15m in-memory access token; family revocation on reuse) | **L** | `tlc-spec-lean` (`full`) + ADR-0004 + `security-audit` | Strong (`High`) plan; Balanced build | Rotation & theft-reuse revocation tests + local `test:e2e:record` video |
| **1.3** | **Append-only Audit Log (`audit_logs`)** (immutable trail without PII/secrets for auth, OAuth, export, deletion, and financial mutations) | **M** | `tlc-spec-lean` (`light`) + ADR-0005 | Balanced (`Medium`) | `audit_logs` query snapshot + secret/PII redaction test |

---

## Wave 2 — Financial Product & AI Engineering (Active)

| PR | Deliverable | Size | Spec / Skill | Model & Effort | Required PR Evidence |
| --- | --- | --- | --- | --- | --- |
| **2.1** | **12-month idempotent seed + Historical Analytics Dashboard** (monthly/yearly cashflow, category breakdown, budgets & overspend alerts) | **M** | `tlc-spec-lean` (`light`) | Balanced (`Medium`) | SQL aggregation tests + 12-month dashboard screenshots/video |
| **2.2** | **Idempotent OFX/CSV Statement Import + BullMQ/Redis** (FITID/hash deduplication, async worker queue, batch review UI + AI categorization) | **L** | `tlc-spec-lean` (`full`) + ADR-0006 | Strong (`Medium/High`) | Re-import idempotency proof (0 duplicates) + upload-to-review video |
| **2.3** | **Proactive AI Copilot + SSE Streaming + CI AI Evals** (persisted chat history, proactive insights from Analytics, golden dataset evals in CI) | **L** | `tlc-spec-lean` (`full`) + ADR-0007 + `security-audit` (LLM) | Strong (`High`) | AI Evals scorecard (accuracy, zero ungrounded inference, p95 latency) |

---

## Wave 3 — Observability & Performance (Deferred for Future Review)

| PR | Deliverable | Size | Spec / Skill | Model & Effort | Required PR Evidence |
| --- | --- | --- | --- | --- | --- |
| **3.1** | **OpenTelemetry end-to-end + `traceId`-correlated structured logs** (HTTP → NestJS → Prisma → LLM GenAI conventions) | **M** | `tlc-spec-lean` (`light`) + ADR-0008 | Balanced (`Medium`) | Trace screenshot (Jaeger/Tempo local) + correlated JSON log sample |
| **3.2** | **Cursor-based pagination + Redis cache + `k6` load benchmark** | **M** | `tlc-spec-lean` (`light`) + `benchmark-checklist` | Balanced (`Medium`) | `k6` before/after report (RPS, p95/p99, error rate) |

---

## Wave 4 — Public Deploy & AWS IaC (Deferred for Future Review)

| PR | Deliverable | Size | Spec / Skill | Model & Effort | Required PR Evidence |
| --- | --- | --- | --- | --- | --- |
| **4.1** | **Public Deploy + 1-Click Demo Account** (live URL + resettable 12-month demo account) | **S** | Short checklist | Fast (`Low`) | Live URL + smoke test against production |
| **4.2** | **AWS CDK (`infra/`) + C4 Diagram + FinOps Estimate** (CloudFront/S3, ECS/App Runner, private RDS, Secrets Manager, WAF) | **L** | `aws-cdk` + `tlc-spec-lean` (`light`) + ADR-0009 | Strong (`Medium`) | `cdk synth`/`cdk diff` output, C4 diagram, monthly cost table |
