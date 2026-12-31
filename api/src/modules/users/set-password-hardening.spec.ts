import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { hash } from 'bcryptjs';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureApp } from 'src/app.setup';
import { ExpenseIntentExtractor } from 'src/modules/transaction-chat/expense-intent';
import { PrismaService } from 'src/shared/database/prisma.service';
import {
  GoogleOAuthAdapter,
  OAuthProfile,
  OAuthProviderRegistry,
} from '../auth/oauth.providers';
import { PasswordResetMailer, PasswordResetMessage } from '../auth/password-reset.mailer';
import { hashRefreshToken } from '../auth/refresh-token.service';

function getSetCookies(res: { headers: Record<string, unknown> }): string[] {
  const raw = res.headers['set-cookie'];
  return Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? [raw] : [];
}

function findCookieHeader(res: { headers: Record<string, unknown> }, name: string): string | undefined {
  return getSetCookies(res).find(entry => entry.startsWith(`${name}=`));
}

function extractCookieValue(header: string): string {
  const firstPart = header.split(';')[0];
  return firstPart.slice(firstPart.indexOf('=') + 1);
}

describe('setPassword (M3), resetPassword & account deletion session revocation', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let originalEnv: NodeJS.ProcessEnv;
  const sentMessages: PasswordResetMessage[] = [];
  const sendResetCode = vi.fn<PasswordResetMailer['sendResetCode']>();
  const googleExchange = vi.fn<() => Promise<OAuthProfile>>();

  beforeAll(async () => {
    originalEnv = process.env;
    const databaseUrl = process.env.TEST_DATABASE_URL;
    if (!databaseUrl || new URL(databaseUrl).searchParams.get('schema') !== 'expense_chat_test') {
      throw new Error('Set TEST_DATABASE_URL to a disposable PostgreSQL database using schema expense_chat_test.');
    }
    process.env = {
      ...originalEnv,
      DATABASE_URL: databaseUrl,
      JWT_SECRET: 'fincheck-integration-test-secret',
      ALLOWED_ORIGINS: 'http://localhost:5173',
      TRUST_PROXY: '1',
      OAUTH_GOOGLE_CLIENT_ID: 'google-client-id',
      OAUTH_GOOGLE_CLIENT_SECRET: 'google-client-secret',
    };

    const { AppModule } = await import('src/app.module');
    const googleAdapter = new GoogleOAuthAdapter(process.env);
    googleAdapter.exchangeCode = googleExchange as GoogleOAuthAdapter['exchangeCode'];

    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ExpenseIntentExtractor)
      .useValue({ async extract() { throw new Error('Disabled'); } })
      .overrideProvider(PasswordResetMailer)
      .useValue({ sendResetCode })
      .overrideProvider(OAuthProviderRegistry)
      .useValue(new OAuthProviderRegistry([googleAdapter]))
      .compile();

    app = mod.createNestApplication();
    configureApp(app, process.env);
    await app.init();
    prisma = app.get(PrismaService);
  });

  beforeEach(async () => {
    sentMessages.length = 0;
    sendResetCode.mockReset();
    sendResetCode.mockImplementation(async msg => {
      sentMessages.push(msg);
    });
    googleExchange.mockReset();
    await prisma.refreshToken.deleteMany();
    await prisma.oAuthAccount.deleteMany();
    await prisma.emailOtpCode.deleteMany();
    await prisma.passwordResetCode.deleteMany();
    await prisma.accountDeletionCode.deleteMany();
    await prisma.bankAccount.deleteMany();
    await prisma.user.deleteMany();
  });

  afterAll(async () => {
    await app.close();
    process.env = originalEnv;
  });

  async function signIn(email: string, password: string, ip: string) {
    const res = await request(app.getHttpServer())
      .post('/auth/signin')
      .set('X-Forwarded-For', ip)
      .send({ email, password })
      .expect(200);
    return {
      accessToken: res.body.accessToken as string,
      refreshToken: extractCookieValue(findCookieHeader(res, 'fincheck_refresh_token')!),
    };
  }

  async function signInViaGoogle(email: string, providerAccountId: string) {
    const startRes = await request(app.getHttpServer())
      .get('/auth/oauth/google/start')
      .query({ redirectUri: 'http://localhost:5173/oauth/callback/google' })
      .expect(200);
    const nonceCookie = findCookieHeader(startRes, 'fincheck_oauth_nonce')!.split(';')[0];
    const state = new URL(startRes.body.authorizationUrl).searchParams.get('state')!;
    googleExchange.mockResolvedValueOnce({
      providerAccountId,
      verifiedEmail: email,
      name: 'OAuth User',
    });
    const callbackRes = await request(app.getHttpServer())
      .post('/auth/oauth/google/callback')
      .set('Cookie', nonceCookie)
      .send({ code: 'oauth-code', state, redirectUri: 'http://localhost:5173/oauth/callback/google' })
      .expect(200);
    return {
      accessToken: callbackRes.body.accessToken as string,
      refreshToken: extractCookieValue(findCookieHeader(callbackRes, 'fincheck_refresh_token')!),
    };
  }

  it('revokes all existing access and refresh sessions and issues a fresh session to the caller', async () => {
    const user = await prisma.user.create({
      data: {
        name: 'Password User',
        email: 'm3-change@example.com',
        password: await hash('OldPass@123', 10),
        emailVerifiedAt: new Date(),
      },
    });

    const deviceA = await signIn('m3-change@example.com', 'OldPass@123', '198.51.120.1');
    const deviceB = await signIn('m3-change@example.com', 'OldPass@123', '198.51.120.2');

    const res = await request(app.getHttpServer())
      .post('/users/me/password')
      .set('X-Forwarded-For', '198.51.120.1')
      .set('Authorization', `Bearer ${deviceA.accessToken}`)
      .send({ currentPassword: 'OldPass@123', password: 'NewPass@456' })
      .expect(200);

    expect(res.body.message).toBe('Password updated successfully.');
    expect(typeof res.body.accessToken).toBe('string');
    const freshAt = res.body.accessToken as string;
    const freshCookie = findCookieHeader(res, 'fincheck_refresh_token');
    expect(freshCookie).toBeDefined();
    const freshRefresh = extractCookieValue(freshCookie!);

    const updatedUser = await prisma.user.findUnique({ where: { id: user.id } });
    expect(updatedUser!.tokenVersion).toBe(1);
    expect(updatedUser!.passwordChangedAt).not.toBeNull();

    // Old refresh tokens revoked in DB and fail POST /auth/refresh
    for (const oldToken of [deviceA.refreshToken, deviceB.refreshToken]) {
      const row = await prisma.refreshToken.findUnique({
        where: { tokenHash: hashRefreshToken(oldToken) },
      });
      expect(row!.revokedAt).not.toBeNull();

      await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('X-Forwarded-For', '198.51.120.3')
        .set('X-Fincheck-CSRF', '1')
        .set('Cookie', `fincheck_refresh_token=${oldToken}`)
        .expect(401);
    }

    // Old access tokens fail GET /users/me with 401
    for (const oldAt of [deviceA.accessToken, deviceB.accessToken]) {
      await request(app.getHttpServer())
        .get('/users/me')
        .set('Authorization', `Bearer ${oldAt}`)
        .expect(401);
    }

    // Fresh caller session works for API + refresh rotation
    await request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${freshAt}`)
      .expect(200);

    await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', '198.51.120.4')
      .set('X-Fincheck-CSRF', '1')
      .set('Cookie', `fincheck_refresh_token=${freshRefresh}`)
      .expect(200);
  });

  it('requires recent interactive authentication for initial password setup and rate-limits failed password checks', async () => {
    // 1. OAuth-only user with stale authTime (16m old) -> 403 REAUTH_REQUIRED
    const staleOAuth = await signInViaGoogle('stale-oauth@example.com', 'google-stale-1');
    const staleRow = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(staleOAuth.refreshToken) },
    });
    await prisma.refreshToken.update({
      where: { id: staleRow!.id },
      data: { authenticatedAt: new Date(Date.now() - 16 * 60 * 1000) },
    });
    const refreshedStale = await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', '198.51.121.1')
      .set('X-Fincheck-CSRF', '1')
      .set('Cookie', `fincheck_refresh_token=${staleOAuth.refreshToken}`)
      .expect(200);
    const staleAt = refreshedStale.body.accessToken as string;
    const staleT2 = extractCookieValue(findCookieHeader(refreshedStale, 'fincheck_refresh_token')!);

    const reauthRes = await request(app.getHttpServer())
      .post('/users/me/password')
      .set('X-Forwarded-For', '198.51.121.1')
      .set('Authorization', `Bearer ${staleAt}`)
      .send({ password: 'Backdoor@123' })
      .expect(403);
    expect(reauthRes.body.code).toBe('REAUTH_REQUIRED');

    const staleUserAfter = await prisma.user.findUnique({
      where: { email: 'stale-oauth@example.com' },
    });
    expect(staleUserAfter!.password).toBeNull();
    const staleT2Row = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(staleT2) },
    });
    expect(staleT2Row!.revokedAt).toBeNull();

    // 2. OAuth-only user with fresh authTime -> 200 { message, accessToken }
    const freshOAuth = await signInViaGoogle('fresh-oauth@example.com', 'google-fresh-1');
    const freshSetRes = await request(app.getHttpServer())
      .post('/users/me/password')
      .set('X-Forwarded-For', '198.51.121.2')
      .set('Authorization', `Bearer ${freshOAuth.accessToken}`)
      .send({ password: 'InitialPass@123' })
      .expect(200);
    expect(typeof freshSetRes.body.accessToken).toBe('string');

    // 3. Password user: 5 wrong currentPassword attempts -> 400 each; 6th -> 429 even from a new IP
    await prisma.user.create({
      data: {
        name: 'Rate Limit User',
        email: 'ratelimit-pass@example.com',
        password: await hash('RightPass@123', 10),
        emailVerifiedAt: new Date(),
      },
    });
    const rlSession = await signIn('ratelimit-pass@example.com', 'RightPass@123', '198.51.121.10');
    for (let i = 0; i < 5; i += 1) {
      await request(app.getHttpServer())
        .post('/users/me/password')
        .set('X-Forwarded-For', `198.51.121.${20 + i}`)
        .set('Authorization', `Bearer ${rlSession.accessToken}`)
        .send({ currentPassword: 'WrongPass@999', password: 'NewPass@456' })
        .expect(400);
    }
    await request(app.getHttpServer())
      .post('/users/me/password')
      .set('X-Forwarded-For', '198.51.121.99')
      .set('Authorization', `Bearer ${rlSession.accessToken}`)
      .send({ currentPassword: 'RightPass@123', password: 'NewPass@456' })
      .expect(429);

    // 4. Parallel wrong attempts cannot exceed the 5-failure limit
    await prisma.user.create({
      data: {
        name: 'Parallel Limit User',
        email: 'parallel-limit@example.com',
        password: await hash('RightPass@123', 10),
        emailVerifiedAt: new Date(),
      },
    });
    const parallelSession = await signIn('parallel-limit@example.com', 'RightPass@123', '198.51.121.200');
    const parallelResponses = await Promise.all(
      Array.from({ length: 7 }, (_, idx) =>
        request(app.getHttpServer())
          .post('/users/me/password')
          .set('X-Forwarded-For', `198.51.121.${201 + idx}`)
          .set('Authorization', `Bearer ${parallelSession.accessToken}`)
          .send({ currentPassword: 'WrongPass@999', password: 'NewPass@456' }),
      ),
    );
    const badRequestCount = parallelResponses.filter(r => r.status === 400).length;
    const throttledCount = parallelResponses.filter(r => r.status === 429).length;
    expect(badRequestCount).toBe(5);
    expect(throttledCount).toBe(2);
  });

  it('revokes all refresh families on password reset and account deletion while preserving AuthGuard check order', async () => {
    // 1. resetPassword revokes all refresh families and clears cookie
    await prisma.user.create({
      data: {
        name: 'Reset User',
        email: 'reset-revoke@example.com',
        password: await hash('OldPass@123', 10),
        emailVerifiedAt: new Date(),
      },
    });
    const resetSession = await signIn('reset-revoke@example.com', 'OldPass@123', '198.51.122.1');

    await request(app.getHttpServer())
      .post('/auth/forgot-password')
      .set('X-Forwarded-For', '198.51.122.1')
      .send({ email: 'reset-revoke@example.com' })
      .expect(200);
    const resetCode = sentMessages.find(m => m.to === 'reset-revoke@example.com')?.code;

    const resetRes = await request(app.getHttpServer())
      .post('/auth/reset-password')
      .set('X-Forwarded-For', '198.51.122.1')
      .send({ email: 'reset-revoke@example.com', code: resetCode, password: 'BrandNewPass@123' })
      .expect(200);
    expect(findCookieHeader(resetRes, 'fincheck_refresh_token')).toContain('Max-Age=0');

    const resetRow = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(resetSession.refreshToken) },
    });
    expect(resetRow!.revokedAt).not.toBeNull();
    await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', '198.51.122.1')
      .set('X-Fincheck-CSRF', '1')
      .set('Cookie', `fincheck_refresh_token=${resetSession.refreshToken}`)
      .expect(401);

    // 2. confirmAccountDeletion revokes all refresh families, clears cookie, and AuthGuard returns 401 (not 403)
    await prisma.user.create({
      data: {
        name: 'Delete User',
        email: 'delete-revoke@example.com',
        password: await hash('DeletePass@123', 10),
        emailVerifiedAt: new Date(),
      },
    });
    const delSession = await signIn('delete-revoke@example.com', 'DeletePass@123', '198.51.122.2');

    await request(app.getHttpServer())
      .post('/users/me/delete/request')
      .set('X-Forwarded-For', '198.51.122.2')
      .set('Authorization', `Bearer ${delSession.accessToken}`)
      .expect(200);
    const delCode = sentMessages.find(m => m.to === 'delete-revoke@example.com')?.code;

    const delRes = await request(app.getHttpServer())
      .post('/users/me/delete/confirm')
      .set('X-Forwarded-For', '198.51.122.2')
      .set('Authorization', `Bearer ${delSession.accessToken}`)
      .send({ code: delCode, confirmation: 'DELETE' })
      .expect(200);
    expect(findCookieHeader(delRes, 'fincheck_refresh_token')).toContain('Max-Age=0');

    const delRow = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(delSession.refreshToken) },
    });
    expect(delRow!.revokedAt).not.toBeNull();
    await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', '198.51.122.2')
      .set('X-Fincheck-CSRF', '1')
      .set('Cookie', `fincheck_refresh_token=${delSession.refreshToken}`)
      .expect(401);

    // Stale AT_2 must fail with 401 (tokenVersion checked BEFORE deletedAt), NOT 403 ACCOUNT_PENDING_DELETION
    await request(app.getHttpServer())
      .post('/bank-accounts')
      .set('Authorization', `Bearer ${delSession.accessToken}`)
      .send({ name: 'Blocked', initialBalance: 0, type: 'CHECKING', color: '#000000' })
      .expect(401);
  });
});
