# ADR-0005: API edge hardening, OpenAPI documentation, and healthcheck probes

- **Status:** Accepted
- **Date:** 2026-12-30

## Context

Prior to Wave 1 security work, the NestJS API used permissive default CORS (`app.enableCors()`), lacked security headers (`helmet`), did not reject unknown request body properties (`forbidNonWhitelisted`), had no HTTP rate limiting on `POST /auth/signin`, and exposed no OpenAPI contract or liveness/readiness probes for container/orchestrator checks.

## Decision

1. **Shared edge setup (`configureApp` in `api/src/app.setup.ts`):** both production bootstrap (`main.ts`) and integration/E2E test servers (`create-integration-app.ts`, `e2e-server.ts`) run through `configureApp(app, envConfig)` so test suites exercise the exact same HTTP edge rules as production.
2. **Security headers, CORS & proxy trust:** enabled `helmet()` (with `contentSecurityPolicy` deferred to PR 1.2), strict origin allowlist via `ALLOWED_ORIGINS` (`parseAllowedOrigins` with `credentials: true`), and configurable `TRUST_PROXY` (`parseTrustProxy`).
3. **Strict input validation & throttling:** configured global `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })` and `@nestjs/throttler` (`ThrottlerGuard`) with a tight limit (`10` requests per `60s`) on `POST /auth/signin`.
4. **OpenAPI & public health probes (`HealthController`):** exposed Swagger UI at `/docs` and OpenAPI JSON at `/docs-json`, plus `@SetPublic()` liveness (`GET /health`) and PostgreSQL readiness (`GET /ready` running `SELECT 1`, returning `503` when unavailable) endpoints.

## Alternatives Considered

- **Configuring middleware only in `main.ts`:** rejected because integration and Playwright E2E suites would silently bypass CORS, `ValidationPipe`, and throttler behavior.
- **Enabling strict CSP immediately:** deferred to PR 1.2 alongside refresh-token cookie migration so frontend asset policies are designed together.

## Consequences

- Unknown payload fields fail fast with `400`, unallowed origins are blocked by CORS, and `POST /auth/signin` is rate-limited at the HTTP edge.
- Future Wave 1/Wave 3 deployments have standard `/health`, `/ready`, and `/docs-json` endpoints out of the box.
