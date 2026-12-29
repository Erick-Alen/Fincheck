import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { UserRole } from '@prisma/client';
import { hash } from 'bcryptjs';
import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExpenseIntentExtractor } from 'src/modules/transaction-chat/expense-intent';
import { PrismaService } from 'src/shared/database/prisma.service';
import {
  GoogleOAuthAdapter,
  MicrosoftOAuthAdapter,
  OAuthProfile,
  OAuthProviderRegistry,
} from './oauth.providers';
import { PasswordResetMailer, PasswordResetMessage } from './password-reset.mailer';

describe('Social OAuth, Email OTP, and RBAC', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let originalEnv: NodeJS.ProcessEnv;
  let testCaseIndex = 0;
  let testIp = '198.51.100.1';
  const sentMessages: PasswordResetMessage[] = [];
  const sendResetCode = vi.fn<PasswordResetMailer['sendResetCode']>();
  const googleExchange = vi.fn<() => Promise<OAuthProfile>>();
  const microsoftExchange = vi.fn<() => Promise<OAuthProfile>>();

  async function bootWithAdapters(envOverrides: Record<string, string> = {}) {
    const databaseUrl = process.env.TEST_DATABASE_URL;
    if (!databaseUrl || new URL(databaseUrl).searchParams.get('schema') !== 'expense_chat_test') {
      throw new Error('Set TEST_DATABASE_URL to a disposable PostgreSQL database using schema expense_chat_test.');
    }
    process.env = {
      ...originalEnv,
      DATABASE_URL: databaseUrl,
      JWT_SECRET: 'fincheck-integration-test-secret',
      OAUTH_GOOGLE_CLIENT_ID: 'google-client-id',
      OAUTH_GOOGLE_CLIENT_SECRET: 'google-client-secret',
      OAUTH_MICROSOFT_CLIENT_ID: 'ms-client-id',
      OAUTH_MICROSOFT_CLIENT_SECRET: 'ms-client-secret',
      ...envOverrides,
    };

    const { AppModule } = await import('src/app.module');
    const googleAdapter = new GoogleOAuthAdapter(process.env);
    googleAdapter.exchangeCode = googleExchange as GoogleOAuthAdapter['exchangeCode'];
    const microsoftAdapter = new MicrosoftOAuthAdapter(process.env);
    microsoftAdapter.exchangeCode = microsoftExchange as MicrosoftOAuthAdapter['exchangeCode'];

    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ExpenseIntentExtractor)
      .useValue({ async extract() { throw new Error('Disabled'); } })
      .overrideProvider(PasswordResetMailer)
      .useValue({ sendResetCode })
      .overrideProvider(OAuthProviderRegistry)
      .useValue(new OAuthProviderRegistry([googleAdapter, microsoftAdapter]))
      .compile();

    const instance = mod.createNestApplication();
    instance.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await instance.init();
    return { instance, db: instance.get(PrismaService) };
  }

  beforeAll(async () => {
    originalEnv = process.env;
    const booted = await bootWithAdapters();
    app = booted.instance;
    prisma = booted.db;
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    process.env = originalEnv;
  });

  beforeEach(async () => {
    testCaseIndex += 1;
    testIp = `203.0.113.${testCaseIndex}`;
    sentMessages.length = 0;
    sendResetCode.mockReset();
    sendResetCode.mockImplementation(async msg => {
      sentMessages.push(msg);
    });
    googleExchange.mockReset();
    microsoftExchange.mockReset();
    await prisma.emailOtpCode.deleteMany();
    await prisma.oAuthAccount.deleteMany();
  });

  it('discovers configured OAuth providers and issues PKCE authorization URLs', async () => {
    const providersRes = await request(app.getHttpServer()).get('/auth/providers').expect(200);
    expect(providersRes.body).toEqual({
      oauth: ['google', 'microsoft'],
      emailOtp: true,
    });

    const redirectUri = 'http://127.0.0.1:3000/oauth/callback/google';
    const googleStart = await request(app.getHttpServer())
      .get('/auth/oauth/google/start')
      .query({ redirectUri })
      .expect(200);
    const googleUrl = new URL(googleStart.body.authorizationUrl as string);
    expect(googleUrl.origin + googleUrl.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(googleUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(googleUrl.searchParams.get('code_challenge')).toBeTruthy();
    expect(googleUrl.searchParams.get('state')).toBeTruthy();
    expect(googleUrl.searchParams.get('redirect_uri')).toBe(redirectUri);

    const msRedirectUri = 'http://127.0.0.1:3000/oauth/callback/microsoft';
    const msStart = await request(app.getHttpServer())
      .get('/auth/oauth/microsoft/start')
      .query({ redirectUri: msRedirectUri })
      .expect(200);
    const msUrl = new URL(msStart.body.authorizationUrl as string);
    expect(msUrl.origin).toBe('https://login.microsoftonline.com');
    expect(msUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(msUrl.searchParams.get('state')).toBeTruthy();

    await request(app.getHttpServer())
      .get('/auth/oauth/github/start')
      .query({ redirectUri })
      .expect(400);

    const partial = await bootWithAdapters({
      OAUTH_GOOGLE_CLIENT_ID: '',
      OAUTH_GOOGLE_CLIENT_SECRET: '',
    });
    try {
      const partialProviders = await request(partial.instance.getHttpServer()).get('/auth/providers').expect(200);
      expect(partialProviders.body).toEqual({ oauth: ['microsoft'], emailOtp: true });
      await request(partial.instance.getHttpServer())
        .get('/auth/oauth/google/start')
        .query({ redirectUri })
        .expect(503);
    } finally {
      await partial.instance.close();
    }
  });

  function extractNonceCookie(res: { headers: Record<string, unknown> }): string {
    const raw = res.headers['set-cookie'];
    const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
    const match = list.find(header => header.startsWith('fincheck_oauth_nonce='));
    if (!match) {
      throw new Error('Expected fincheck_oauth_nonce Set-Cookie header');
    }
    return match.split(';')[0];
  }

  it('completes Google and Microsoft OAuth callbacks, rejects auto-linking existing emails, and rejects invalid states', async () => {
    const googleRedirect = 'http://127.0.0.1:3000/oauth/callback/google';
    const googleStart = await request(app.getHttpServer())
      .get('/auth/oauth/google/start')
      .query({ redirectUri: googleRedirect })
      .expect(200);
    const googleState = new URL(googleStart.body.authorizationUrl as string).searchParams.get('state')!;
    const googleCookie = extractNonceCookie(googleStart);

    await request(app.getHttpServer())
      .post('/auth/oauth/google/callback')
      .set('Cookie', googleCookie)
      .send({ code: 'auth-code-1', state: `${googleState}tampered`, redirectUri: googleRedirect })
      .expect(400);

    const googleEmail = `google-${randomUUID()}@fincheck.local`;
    googleExchange.mockResolvedValueOnce({
      providerAccountId: `google-sub-${randomUUID()}`,
      verifiedEmail: null,
      name: 'Unverified User',
    });
    await request(app.getHttpServer())
      .post('/auth/oauth/google/callback')
      .set('Cookie', googleCookie)
      .send({ code: 'auth-code-1', state: googleState, redirectUri: googleRedirect })
      .expect(400);

    const googleSub = `google-sub-${randomUUID()}`;
    googleExchange.mockResolvedValueOnce({
      providerAccountId: googleSub,
      verifiedEmail: googleEmail,
      name: 'Google User',
    });
    const googleCallback = await request(app.getHttpServer())
      .post('/auth/oauth/google/callback')
      .set('Cookie', googleCookie)
      .send({ code: 'auth-code-2', state: googleState, redirectUri: googleRedirect })
      .expect(200);
    expect(typeof googleCallback.body.accessToken).toBe('string');

    const createdUser = await prisma.user.findUniqueOrThrow({
      where: { email: googleEmail },
      include: { categories: true, oauthAccounts: true },
    });
    expect(createdUser.password).toBeNull();
    expect(createdUser.emailVerifiedAt).not.toBeNull();
    expect(createdUser.categories.length).toBeGreaterThan(0);
    expect(createdUser.oauthAccounts).toEqual([
      expect.objectContaining({ provider: 'google', providerAccountId: googleSub }),
    ]);

    await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email: googleEmail, password: 'AnyPassword@123' })
      .expect(401);

    const msRedirect = 'http://127.0.0.1:3000/oauth/callback/microsoft';
    const msStart = await request(app.getHttpServer())
      .get('/auth/oauth/microsoft/start')
      .query({ redirectUri: msRedirect })
      .expect(200);
    const msState = new URL(msStart.body.authorizationUrl as string).searchParams.get('state')!;
    const msCookie = extractNonceCookie(msStart);
    const msSub = `ms-sub-${randomUUID()}`;
    microsoftExchange.mockResolvedValueOnce({
      providerAccountId: msSub,
      verifiedEmail: googleEmail,
      name: 'Google User',
    });
    const msCallback = await request(app.getHttpServer())
      .post('/auth/oauth/microsoft/callback')
      .set('Cookie', msCookie)
      .send({ code: 'ms-code-1', state: msState, redirectUri: msRedirect })
      .expect(409);
    expect(msCallback.body.code).toBe('OAUTH_ACCOUNT_EXISTS');

    const linkedCount = await prisma.oAuthAccount.count({ where: { userId: createdUser.id } });
    expect(linkedCount).toBe(1);

    microsoftExchange.mockRejectedValueOnce(new Error('Upstream Microsoft error'));
    await request(app.getHttpServer())
      .post('/auth/oauth/microsoft/callback')
      .set('Cookie', msCookie)
      .send({ code: 'ms-code-2', state: msState, redirectUri: msRedirect })
      .expect(503);

    await prisma.user.delete({ where: { id: createdUser.id } });
    expect(await prisma.oAuthAccount.count({ where: { userId: createdUser.id } })).toBe(0);
  });

  it('issues hashed 6-digit email OTPs without enumerating unknown emails', async () => {
    const email = `otp-${randomUUID()}@fincheck.local`;
    const user = await prisma.user.create({
      data: { name: 'OTP User', email, password: await hash('Pass@1234', 12) },
    });

    const unknownRes = await request(app.getHttpServer())
      .post('/auth/otp/request')
      .set('X-Forwarded-For', testIp)
      .send({ email: `missing-${randomUUID()}@fincheck.local` })
      .expect(200);
    expect(sendResetCode).not.toHaveBeenCalled();

    const firstRes = await request(app.getHttpServer())
      .post('/auth/otp/request')
      .set('X-Forwarded-For', testIp)
      .send({ email })
      .expect(200);
    expect(firstRes.body).toEqual(unknownRes.body);
    expect(sentMessages[0].code).toMatch(/^\d{6}$/);
    expect(sentMessages[0].purpose).toBe('login');

    const firstRow = await prisma.emailOtpCode.findFirstOrThrow({ where: { userId: user.id } });
    const expectedHash = createHash('sha256').update(`${user.id}:${sentMessages[0].code}`).digest('hex');
    expect(firstRow.codeHash).toBe(expectedHash);

    await request(app.getHttpServer())
      .post('/auth/otp/request')
      .set('X-Forwarded-For', testIp)
      .send({ email })
      .expect(200);
    const refreshedFirst = await prisma.emailOtpCode.findUniqueOrThrow({ where: { id: firstRow.id } });
    expect(refreshedFirst.consumedAt).not.toBeNull();

    sendResetCode.mockRejectedValueOnce(new Error('Mailer offline'));
    await request(app.getHttpServer())
      .post('/auth/otp/request')
      .set('X-Forwarded-For', testIp)
      .send({ email })
      .expect(503);

    await request(app.getHttpServer())
      .post('/auth/otp/request')
      .set('X-Forwarded-For', testIp)
      .send({ email: 'not-an-email' })
      .expect(400);

    await request(app.getHttpServer())
      .post('/auth/otp/request')
      .set('X-Forwarded-For', testIp)
      .send({ email })
      .expect(200);
    await request(app.getHttpServer())
      .post('/auth/otp/request')
      .set('X-Forwarded-For', testIp)
      .send({ email })
      .expect(429);
  });

  it('verifies email OTPs and blocks replay, lockouts, and expiry', async () => {
    const email = `otp-verify-${randomUUID()}@fincheck.local`;
    const user = await prisma.user.create({
      data: { name: 'Verify User', email, password: null },
    });

    await request(app.getHttpServer())
      .post('/auth/otp/request')
      .set('X-Forwarded-For', testIp)
      .send({ email })
      .expect(200);
    const validCode = sentMessages[0].code;

    const verifyRes = await request(app.getHttpServer())
      .post('/auth/otp/verify')
      .set('X-Forwarded-For', testIp)
      .send({ email, code: validCode })
      .expect(200);
    expect(typeof verifyRes.body.accessToken).toBe('string');

    await request(app.getHttpServer())
      .post('/auth/otp/verify')
      .set('X-Forwarded-For', testIp)
      .send({ email, code: validCode })
      .expect(400);

    await request(app.getHttpServer())
      .post('/auth/otp/request')
      .set('X-Forwarded-For', testIp)
      .send({ email })
      .expect(200);
    const secondCode = sentMessages[1].code;
    const wrongCode = secondCode === '000000' ? '111111' : '000000';

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await request(app.getHttpServer())
        .post('/auth/otp/verify')
        .set('X-Forwarded-For', testIp)
        .send({ email, code: wrongCode })
        .expect(400);
    }
    await request(app.getHttpServer())
      .post('/auth/otp/verify')
      .set('X-Forwarded-For', testIp)
      .send({ email, code: secondCode })
      .expect(400);

    await request(app.getHttpServer())
      .post('/auth/otp/request')
      .set('X-Forwarded-For', testIp)
      .send({ email })
      .expect(200);
    const thirdCode = sentMessages[2].code;
    const latest = await prisma.emailOtpCode.findFirstOrThrow({
      where: { userId: user.id, consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    await prisma.emailOtpCode.update({
      where: { id: latest.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await request(app.getHttpServer())
      .post('/auth/otp/verify')
      .set('X-Forwarded-For', testIp)
      .send({ email, code: thirdCode })
      .expect(400);
  });

  it('enforces RBAC roles on protected routes against live database roles', async () => {
    const standardEmail = `user-${randomUUID()}@fincheck.local`;
    const adminEmail = `admin-${randomUUID()}@fincheck.local`;
    const password = 'RolePass@123';

    await prisma.user.create({
      data: {
        name: 'Standard',
        email: standardEmail,
        password: await hash(password, 12),
        role: UserRole.USER,
        emailVerifiedAt: new Date(),
      },
    });
    const admin = await prisma.user.create({
      data: {
        name: 'Admin',
        email: adminEmail,
        password: await hash(password, 12),
        role: UserRole.ADMIN,
        emailVerifiedAt: new Date(),
      },
    });

    await request(app.getHttpServer()).get('/users/admin/summary').expect(401);

    const userLogin = await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email: standardEmail, password })
      .expect(200);
    await request(app.getHttpServer())
      .get('/users/admin/summary')
      .set('Authorization', `Bearer ${userLogin.body.accessToken as string}`)
      .expect(403);

    const adminLogin = await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email: adminEmail, password })
      .expect(200);
    const adminToken = adminLogin.body.accessToken as string;

    const summaryRes = await request(app.getHttpServer())
      .get('/users/admin/summary')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(summaryRes.body.usersCount).toBeGreaterThanOrEqual(2);

    await prisma.user.update({
      where: { id: admin.id },
      data: { role: UserRole.USER },
    });
    await request(app.getHttpServer())
      .get('/users/admin/summary')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(403);
  });
});
