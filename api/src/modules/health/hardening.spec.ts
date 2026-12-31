import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { hash } from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { configureApp } from 'src/app.setup';
import { ExpenseIntentExtractor } from 'src/modules/transaction-chat/expense-intent';
import { PrismaService } from 'src/shared/database/prisma.service';

describe('Edge hardening, OpenAPI, and Healthchecks', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let originalEnv: NodeJS.ProcessEnv;

  async function bootHardenedApp(customEnv: Record<string, string | undefined> = {}) {
    const databaseUrl = process.env.TEST_DATABASE_URL;
    if (!databaseUrl || new URL(databaseUrl).searchParams.get('schema') !== 'expense_chat_test') {
      throw new Error('Set TEST_DATABASE_URL to a disposable PostgreSQL database using schema expense_chat_test.');
    }

    process.env = {
      ...originalEnv,
      DATABASE_URL: databaseUrl,
      JWT_SECRET: 'fincheck-integration-test-secret',
    };
    for (const [key, value] of Object.entries(customEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }

    const { AppModule } = await import('src/app.module');
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ExpenseIntentExtractor)
      .useValue({
        async extract() {
          throw new Error('Disabled in hardening test');
        },
      })
      .compile();

    const instance = mod.createNestApplication();
    configureApp(instance, process.env);
    await instance.init();
    return { instance, db: instance.get(PrismaService) };
  }

  beforeAll(async () => {
    originalEnv = process.env;
    const booted = await bootHardenedApp({
      ALLOWED_ORIGINS: 'https://app.fincheck.example, http://localhost:5173',
      TRUST_PROXY: '1',
    });
    app = booted.instance;
    prisma = booted.db;
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    process.env = originalEnv;
  });

  it('sets Helmet security headers and suppresses X-Powered-By', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);

    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('enforces strict API CSP on JSON routes and Swagger-scoped CSP on /docs', async () => {
    const normalizeCsp = (value: unknown) =>
      String(value ?? '')
        .split(';')
        .map(part => part.trim())
        .filter(Boolean)
        .join('; ');
    const expectedStrictCsp =
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

    const healthRes = await request(app.getHttpServer()).get('/health').expect(200);
    expect(normalizeCsp(healthRes.headers['content-security-policy'])).toBe(expectedStrictCsp);
    expect(healthRes.headers['x-content-type-options']).toBe('nosniff');
    expect(healthRes.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(healthRes.headers['x-powered-by']).toBeUndefined();

    const docsJsonRes = await request(app.getHttpServer()).get('/docs-json').expect(200);
    expect(normalizeCsp(docsJsonRes.headers['content-security-policy'])).toBe(expectedStrictCsp);

    const docsRes = await request(app.getHttpServer()).get('/docs/').expect(200);
    const docsCsp = String(docsRes.headers['content-security-policy'] ?? '');
    expect(docsCsp).toContain("default-src 'self'");
    expect(docsCsp).toContain("script-src 'self'");
    expect(docsCsp).toContain("style-src 'self' 'unsafe-inline'");
    expect(docsCsp).toContain("img-src 'self' data:");
    expect(docsCsp).toContain("frame-ancestors 'none'");
    expect(docsCsp).not.toContain('upgrade-insecure-requests');
    expect(docsCsp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
  });

  it('allows configured CORS origins with credentials and rejects unlisted origins without wildcard', async () => {
    const allowedRes = await request(app.getHttpServer())
      .get('/health')
      .set('Origin', 'https://app.fincheck.example')
      .expect(200);

    expect(allowedRes.headers['access-control-allow-origin']).toBe('https://app.fincheck.example');
    expect(allowedRes.headers['access-control-allow-credentials']).toBe('true');

    const preflightAllowed = await request(app.getHttpServer())
      .options('/auth/signin')
      .set('Origin', 'https://app.fincheck.example')
      .set('Access-Control-Request-Method', 'POST')
      .expect(204);

    expect(preflightAllowed.headers['access-control-allow-origin']).toBe('https://app.fincheck.example');
    expect(preflightAllowed.headers['access-control-allow-credentials']).toBe('true');

    const disallowedRes = await request(app.getHttpServer())
      .get('/health')
      .set('Origin', 'https://evil.attacker.example')
      .expect(200);

    expect(disallowedRes.headers['access-control-allow-origin']).toBeUndefined();

    const preflightDisallowed = await request(app.getHttpServer())
      .options('/auth/signin')
      .set('Origin', 'https://evil.attacker.example')
      .set('Access-Control-Request-Method', 'POST');

    expect(preflightDisallowed.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('configures Express trust proxy when TRUST_PROXY is set', () => {
    const expressInstance = app.getHttpAdapter().getInstance() as {
      get: (setting: string) => unknown;
    };
    expect(expressInstance.get('trust proxy')).toBe(1);
  });

  it('rejects unknown payload fields with 400 via strict ValidationPipe', async () => {
    const res = await request(app.getHttpServer())
      .post('/auth/signin')
      .set('X-Forwarded-For', '198.51.100.200')
      .send({
        email: 'valid@fincheck.local',
        password: 'ValidPassword@123',
        unexpectedAdminFlag: true,
      })
      .expect(400);

    expect(res.body.message).toEqual(
      expect.arrayContaining([expect.stringContaining('property unexpectedAdminFlag should not exist')]),
    );
  });

  it('exposes public /health, /ready (200 and 503 on DB error), and /docs-json OpenAPI document', async () => {
    const healthRes = await request(app.getHttpServer()).get('/health').expect(200);
    expect(healthRes.body).toEqual({ status: 'ok' });

    const readyRes = await request(app.getHttpServer()).get('/ready').expect(200);
    expect(readyRes.body).toEqual({ status: 'ready', database: 'up' });

    const querySpy = vi
      .spyOn(prisma, '$queryRaw')
      .mockRejectedValueOnce(new Error('Database connection lost'));
    try {
      const degradedRes = await request(app.getHttpServer()).get('/ready').expect(503);
      expect(degradedRes.body).toMatchObject({
        status: 'not_ready',
        database: 'down',
      });
    } finally {
      querySpy.mockRestore();
    }

    const openApiRes = await request(app.getHttpServer()).get('/docs-json').expect(200);
    expect(openApiRes.body.openapi).toMatch(/^3\./);
    expect(openApiRes.body.info?.title).toBe('Fincheck API');
    expect(openApiRes.body.paths).toEqual(
      expect.objectContaining({
        '/health': expect.any(Object),
        '/ready': expect.any(Object),
        '/auth/signin': expect.any(Object),
      }),
    );

    await request(app.getHttpServer()).get('/docs').redirects(1).expect(200);

    const noSwagger = await bootHardenedApp({ ENABLE_SWAGGER: 'false' });
    try {
      await request(noSwagger.instance.getHttpServer()).get('/docs-json').expect(404);
    } finally {
      await noSwagger.instance.close();
    }
  });

  it('enforces configurable global THROTTLE_LIMIT / THROTTLE_TTL_MS', async () => {
    const customThrottled = await bootHardenedApp({
      THROTTLE_TTL_MS: '60000',
      THROTTLE_LIMIT: '3',
      TRUST_PROXY: '1',
    });
    try {
      for (let i = 0; i < 3; i += 1) {
        await request(customThrottled.instance.getHttpServer())
          .get('/health')
          .set('X-Forwarded-For', '198.51.100.250')
          .expect(200);
      }
      await request(customThrottled.instance.getHttpServer())
        .get('/health')
        .set('X-Forwarded-For', '198.51.100.250')
        .expect(429);
    } finally {
      await customThrottled.instance.close();
    }
  });

  it('throttles POST /auth/signin with 429 Too Many Requests after exceeding 10 requests/minute per IP', async () => {
    const email = `throttle-${randomUUID()}@fincheck.local`;
    const password = 'CorrectPassword@123';
    await prisma.user.create({
      data: {
        name: 'Throttle User',
        email,
        password: await hash(password, 4),
        emailVerifiedAt: new Date(),
      },
    });

    const clientIp = '203.0.113.240';
    const otherClientIp = '203.0.113.241';

    for (let attempt = 1; attempt <= 10; attempt += 1) {
      await request(app.getHttpServer())
        .post('/auth/signin')
        .set('X-Forwarded-For', clientIp)
        .send({ email, password: 'WrongPassword@123' })
        .expect(401);
    }

    const throttledRes = await request(app.getHttpServer())
      .post('/auth/signin')
      .set('X-Forwarded-For', clientIp)
      .send({ email, password })
      .expect(429);

    expect(throttledRes.headers['retry-after']).toBeDefined();

    // Distinct client IP behind trusted proxy has an independent bucket
    const allowedOtherIp = await request(app.getHttpServer())
      .post('/auth/signin')
      .set('X-Forwarded-For', otherClientIp)
      .send({ email, password })
      .expect(200);
    expect(typeof allowedOtherIp.body.accessToken).toBe('string');

    await prisma.user.delete({ where: { email } });
  });
});
