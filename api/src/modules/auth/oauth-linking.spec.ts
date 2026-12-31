import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { hash } from 'bcryptjs';
import { randomUUID } from 'node:crypto';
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

describe('OAuth account linking, unlinking, and initial password', () => {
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

  beforeEach(async () => {
    testCaseIndex += 1;
    testIp = `198.51.101.${testCaseIndex}`;
    sentMessages.length = 0;
    sendResetCode.mockReset();
    sendResetCode.mockImplementation(async msg => {
      sentMessages.push(msg);
    });
    googleExchange.mockReset();
    microsoftExchange.mockReset();
    await prisma.oAuthAccount.deleteMany();
    await prisma.emailOtpCode.deleteMany();
    await prisma.passwordResetCode.deleteMany();
    await prisma.user.deleteMany();
  });

  afterAll(async () => {
    await app.close();
    process.env = originalEnv;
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

  async function createSignedInUser(email: string, password: string | null = 'Password@123') {
    const user = await prisma.user.create({
      data: {
        name: email.split('@')[0],
        email,
        password: password ? await hash(password, 12) : null,
        emailVerifiedAt: new Date(),
      },
    });
    let accessToken = '';
    if (password) {
      const res = await request(app.getHttpServer())
        .post('/auth/signin')
        .send({ email, password })
        .expect(200);
      accessToken = res.body.accessToken as string;
    } else {
      const sub = `seed-${randomUUID()}`;
      await prisma.oAuthAccount.create({
        data: { userId: user.id, provider: 'google', providerAccountId: sub },
      });
      const redirectUri = 'http://localhost:5173/oauth/callback/google';
      const start = await request(app.getHttpServer())
        .get('/auth/oauth/google/start')
        .query({ redirectUri })
        .expect(200);
      const state = new URL(start.body.authorizationUrl as string).searchParams.get('state')!;
      const cookie = extractNonceCookie(start);
      googleExchange.mockResolvedValueOnce({
        providerAccountId: sub,
        verifiedEmail: email,
        name: user.name,
      });
      const cb = await request(app.getHttpServer())
        .post('/auth/oauth/google/callback')
        .set('Cookie', cookie)
        .send({ code: 'seed-code', state, redirectUri })
        .expect(200);
      accessToken = cb.body.accessToken as string;
    }
    return { user, accessToken };
  }

  it('links a different-email social account to the signed-in user', async () => {
    const { user, accessToken } = await createSignedInUser('erick.alen@live.com');
    const redirectUri = 'http://localhost:5173/oauth/callback/google/link';

    const startRes = await request(app.getHttpServer())
      .get('/auth/oauth/google/link/start')
      .set('Authorization', `Bearer ${accessToken}`)
      .query({ redirectUri })
      .expect(200);

    const state = new URL(startRes.body.authorizationUrl as string).searchParams.get('state')!;
    const linkCookie = extractNonceCookie(startRes);
    expect(state).toBeTruthy();

    googleExchange.mockResolvedValueOnce({
      providerAccountId: 'google-sub-alen-98',
      verifiedEmail: 'alen.erick98@gmail.com',
      name: 'Erick Alen',
    });

    const linkRes = await request(app.getHttpServer())
      .post('/auth/oauth/google/link/callback')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Cookie', linkCookie)
      .send({ code: 'google-link-code', state, redirectUri })
      .expect(200);

    expect(linkRes.body).toEqual({ linked: true, provider: 'google' });

    const linkedRow = await prisma.oAuthAccount.findUnique({
      where: {
        provider_providerAccountId: {
          provider: 'google',
          providerAccountId: 'google-sub-alen-98',
        },
      },
    });
    expect(linkedRow?.userId).toBe(user.id);

    // Public OAuth sign-in with the linked Google identity resolves to the same @live.com user
    const loginRedirectUri = 'http://localhost:5173/oauth/callback/google';
    const loginStart = await request(app.getHttpServer())
      .get('/auth/oauth/google/start')
      .query({ redirectUri: loginRedirectUri })
      .expect(200);
    const loginState = new URL(loginStart.body.authorizationUrl as string).searchParams.get('state')!;
    const loginCookie = extractNonceCookie(loginStart);
    googleExchange.mockResolvedValueOnce({
      providerAccountId: 'google-sub-alen-98',
      verifiedEmail: 'alen.erick98@gmail.com',
      name: 'Erick Alen',
    });
    const loginCb = await request(app.getHttpServer())
      .post('/auth/oauth/google/callback')
      .set('Cookie', loginCookie)
      .send({ code: 'google-login-code', state: loginState, redirectUri: loginRedirectUri })
      .expect(200);

    const meRes = await request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${loginCb.body.accessToken}`)
      .expect(200);
    expect(meRes.body.email).toBe('erick.alen@live.com');

    // Re-linking the same identity to the same user is idempotent (200)
    const idempotentStart = await request(app.getHttpServer())
      .get('/auth/oauth/google/link/start')
      .set('Authorization', `Bearer ${accessToken}`)
      .query({ redirectUri })
      .expect(200);
    const idempotentState = new URL(idempotentStart.body.authorizationUrl as string).searchParams.get('state')!;
    const idempotentCookie = extractNonceCookie(idempotentStart);
    googleExchange.mockResolvedValueOnce({
      providerAccountId: 'google-sub-alen-98',
      verifiedEmail: 'alen.erick98@gmail.com',
      name: 'Erick Alen',
    });
    await request(app.getHttpServer())
      .post('/auth/oauth/google/link/callback')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Cookie', idempotentCookie)
      .send({ code: 'google-relink-code', state: idempotentState, redirectUri })
      .expect(200);
  });

  it('links identities without a verified email and keeps user-bound state and 409 conflicts', async () => {
    const alice = await createSignedInUser('alice@live.com');
    const bob = await createSignedInUser('bob@live.com');
    const redirectUri = 'http://localhost:5173/oauth/callback/microsoft/link';

    // Unauthenticated requests are rejected (401)
    await request(app.getHttpServer()).get('/users/me/connections').expect(401);
    await request(app.getHttpServer()).get('/auth/oauth/google/link/start').query({ redirectUri }).expect(401);
    await request(app.getHttpServer())
      .post('/auth/oauth/google/link/callback')
      .send({ code: 'c', state: 's', redirectUri })
      .expect(401);
    await request(app.getHttpServer()).delete('/users/me/connections/google').expect(401);
    await request(app.getHttpServer()).post('/users/me/password').send({ password: 'Password@123' }).expect(401);

    // Unknown provider returns 400
    await request(app.getHttpServer())
      .get('/auth/oauth/github/link/start')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .query({ redirectUri })
      .expect(400);

    // Mismatched user state (state minted for Alice, replayed by Bob with Bob's own cookie) returns 400
    const aliceStart = await request(app.getHttpServer())
      .get('/auth/oauth/microsoft/link/start')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .query({ redirectUri })
      .expect(200);
    const aliceState = new URL(aliceStart.body.authorizationUrl as string).searchParams.get('state')!;
    const aliceCookie = extractNonceCookie(aliceStart);

    const bobStart = await request(app.getHttpServer())
      .get('/auth/oauth/microsoft/link/start')
      .set('Authorization', `Bearer ${bob.accessToken}`)
      .query({ redirectUri })
      .expect(200);
    const bobCookie = extractNonceCookie(bobStart);

    await request(app.getHttpServer())
      .post('/auth/oauth/microsoft/link/callback')
      .set('Authorization', `Bearer ${bob.accessToken}`)
      .set('Cookie', bobCookie)
      .send({ code: 'c1', state: aliceState, redirectUri })
      .expect(400);

    // Verified email is NOT required for authenticated linking (200)
    microsoftExchange.mockResolvedValueOnce({
      providerAccountId: 'ms-no-edov-1',
      verifiedEmail: null,
      name: 'Alice MSA',
    });
    const linkNoEmail = await request(app.getHttpServer())
      .post('/auth/oauth/microsoft/link/callback')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .set('Cookie', aliceCookie)
      .send({ code: 'c2', state: aliceState, redirectUri })
      .expect(200);
    expect(linkNoEmail.body).toEqual({ linked: true, provider: 'microsoft' });

    // A later public Microsoft callback for that linked sub signs into Alice even with verifiedEmail: null
    const loginRedirect = 'http://localhost:5173/oauth/callback/microsoft';
    const loginStart = await request(app.getHttpServer())
      .get('/auth/oauth/microsoft/start')
      .query({ redirectUri: loginRedirect })
      .expect(200);
    const loginState = new URL(loginStart.body.authorizationUrl as string).searchParams.get('state')!;
    const loginCookie = extractNonceCookie(loginStart);
    microsoftExchange.mockResolvedValueOnce({
      providerAccountId: 'ms-no-edov-1',
      verifiedEmail: null,
      name: 'Alice MSA',
    });
    const loginRes = await request(app.getHttpServer())
      .post('/auth/oauth/microsoft/callback')
      .set('Cookie', loginCookie)
      .send({ code: 'login-c', state: loginState, redirectUri: loginRedirect })
      .expect(200);
    const meRes = await request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${loginRes.body.accessToken}`)
      .expect(200);
    expect(meRes.body.email).toBe('alice@live.com');

    // Conflict (409) when Microsoft identity already belongs to Bob
    await prisma.oAuthAccount.create({
      data: { userId: bob.user.id, provider: 'microsoft', providerAccountId: 'ms-shared-sub' },
    });
    const conflictStart = await request(app.getHttpServer())
      .get('/auth/oauth/microsoft/link/start')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .query({ redirectUri })
      .expect(200);
    const conflictState = new URL(conflictStart.body.authorizationUrl as string).searchParams.get('state')!;
    const conflictCookie = extractNonceCookie(conflictStart);
    microsoftExchange.mockResolvedValueOnce({
      providerAccountId: 'ms-shared-sub',
      verifiedEmail: 'bob@live.com',
      name: 'Bob',
    });
    await request(app.getHttpServer())
      .post('/auth/oauth/microsoft/link/callback')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .set('Cookie', conflictCookie)
      .send({ code: 'c3', state: conflictState, redirectUri })
      .expect(409);

    // 503 when OAuth provider is unconfigured
    const unconfigured = await bootWithAdapters({
      OAUTH_GOOGLE_CLIENT_ID: '',
      OAUTH_GOOGLE_CLIENT_SECRET: '',
    });
    try {
      await request(unconfigured.instance.getHttpServer())
        .get('/auth/oauth/google/link/start')
        .set('Authorization', `Bearer ${alice.accessToken}`)
        .query({ redirectUri })
        .expect(503);
    } finally {
      await unconfigured.instance.close();
    }
  });

  it('binds link state to the nonce cookie while keeping userId binding and query-free redirect', async () => {
    const alice = await createSignedInUser('nonce-alice@live.com');
    const redirectUri = 'http://localhost:5173/oauth/callback/microsoft/link';

    // Unauthenticated link callback -> 401
    await request(app.getHttpServer())
      .post('/auth/oauth/microsoft/link/callback')
      .send({ code: 'c', state: 's', redirectUri })
      .expect(401);

    const start1 = await request(app.getHttpServer())
      .get('/auth/oauth/microsoft/link/start')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .query({ redirectUri })
      .expect(200);
    const state1 = new URL(start1.body.authorizationUrl as string).searchParams.get('state')!;
    const cookie1 = extractNonceCookie(start1);

    // Missing cookie -> 400, 0 exchange calls
    const missingRes = await request(app.getHttpServer())
      .post('/auth/oauth/microsoft/link/callback')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .send({ code: 'c1', state: state1, redirectUri })
      .expect(400);
    expect(missingRes.body.message).toBe('Invalid or expired OAuth link state.');
    expect(microsoftExchange).toHaveBeenCalledTimes(0);

    // Mismatched cookie -> 400, 0 exchange calls
    const start2 = await request(app.getHttpServer())
      .get('/auth/oauth/microsoft/link/start')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .query({ redirectUri })
      .expect(200);
    const cookie2 = extractNonceCookie(start2);

    const mismatchRes = await request(app.getHttpServer())
      .post('/auth/oauth/microsoft/link/callback')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .set('Cookie', cookie2)
      .send({ code: 'c2', state: state1, redirectUri })
      .expect(400);
    expect(mismatchRes.body.message).toBe('Invalid or expired OAuth link state.');
    expect(microsoftExchange).toHaveBeenCalledTimes(0);

    // Matching cookie with query-free redirect -> 200
    microsoftExchange.mockResolvedValueOnce({
      providerAccountId: 'ms-nonce-ok',
      verifiedEmail: null,
      name: 'Alice Nonce',
    });
    const okRes = await request(app.getHttpServer())
      .post('/auth/oauth/microsoft/link/callback')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .set('Cookie', cookie1)
      .send({ code: 'c3', state: state1, redirectUri })
      .expect(200);
    expect(okRes.body).toEqual({ linked: true, provider: 'microsoft' });
    expect(microsoftExchange).toHaveBeenCalledTimes(1);
  });

  it('prevents unlinking the last sign-in method until another method exists', async () => {
    const { accessToken } = await createSignedInUser('oauth-only@gmail.com', null);

    const initialConn = await request(app.getHttpServer())
      .get('/users/me/connections')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    expect(initialConn.body.hasPassword).toBe(false);
    expect(initialConn.body.linkedProviders).toHaveLength(1);
    expect(initialConn.body.linkedProviders[0].provider).toBe('google');

    // Cannot disconnect sole login method
    await request(app.getHttpServer())
      .delete('/users/me/connections/google')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(400);

    const stillLinked = await request(app.getHttpServer())
      .get('/users/me/connections')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    expect(stillLinked.body.linkedProviders).toHaveLength(1);

    // Set initial password, then old token is rejected (401) and fresh token unlinks Google (200)
    const setPassRes = await request(app.getHttpServer())
      .post('/users/me/password')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ password: 'NewPassword@123' })
      .expect(200);
    expect(typeof setPassRes.body.accessToken).toBe('string');
    const freshToken = setPassRes.body.accessToken as string;

    await request(app.getHttpServer())
      .get('/users/me/connections')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(401);

    const unlinkRes = await request(app.getHttpServer())
      .delete('/users/me/connections/google')
      .set('Authorization', `Bearer ${freshToken}`)
      .expect(200);
    expect(unlinkRes.body).toEqual({ unlinked: true, provider: 'google' });

    const finalConn = await request(app.getHttpServer())
      .get('/users/me/connections')
      .set('Authorization', `Bearer ${freshToken}`)
      .expect(200);
    expect(finalConn.body.hasPassword).toBe(true);
    expect(finalConn.body.linkedProviders).toEqual([]);
  });

  it('allows OAuth-only users to set an initial password and sign in', async () => {
    const { accessToken } = await createSignedInUser('initial-pass@gmail.com', null);

    // Short password rejected (400)
    await request(app.getHttpServer())
      .post('/users/me/password')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ password: 'short' })
      .expect(400);

    // Set initial password
    await request(app.getHttpServer())
      .post('/users/me/password')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ password: 'InitialPass@123' })
      .expect(200);

    const signinRes = await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email: 'initial-pass@gmail.com', password: 'InitialPass@123' })
      .expect(200);
    expect(signinRes.body.accessToken).toEqual(expect.any(String));

    // Also verify reset-password works for OAuth-only users with password === null
    await createSignedInUser('reset-oauth-only@gmail.com', null);
    await request(app.getHttpServer())
      .post('/auth/forgot-password')
      .set('x-forwarded-for', testIp)
      .send({ email: 'reset-oauth-only@gmail.com' })
      .expect(200);
    const code = sentMessages[0]?.code;
    expect(code).toMatch(/^\d{6}$/);

    await request(app.getHttpServer())
      .post('/auth/reset-password')
      .set('x-forwarded-for', testIp)
      .send({
        email: 'reset-oauth-only@gmail.com',
        code,
        password: 'ResetOAuthPass@123',
      })
      .expect(200);

    const resetSigninRes = await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email: 'reset-oauth-only@gmail.com', password: 'ResetOAuthPass@123' })
      .expect(200);
    expect(resetSigninRes.body.accessToken).toEqual(expect.any(String));
  });

  it('serializes concurrent OAuth unlinks on a passwordless user to prevent lockout (L5)', async () => {
    const { user, accessToken } = await createSignedInUser('parallel-unlink@gmail.com', null);

    await prisma.oAuthAccount.createMany({
      data: [
        { userId: user.id, provider: 'google', providerAccountId: 'google-parallel-1' },
        { userId: user.id, provider: 'microsoft', providerAccountId: 'ms-parallel-1' },
      ],
    });

    const [googleRes, msRes] = await Promise.all([
      request(app.getHttpServer())
        .delete('/users/me/connections/google')
        .set('Authorization', `Bearer ${accessToken}`),
      request(app.getHttpServer())
        .delete('/users/me/connections/microsoft')
        .set('Authorization', `Bearer ${accessToken}`),
    ]);

    const statuses = [googleRes.status, msRes.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 400]);

    const remaining = await prisma.oAuthAccount.findMany({ where: { userId: user.id } });
    expect(remaining).toHaveLength(1);
  });
});
