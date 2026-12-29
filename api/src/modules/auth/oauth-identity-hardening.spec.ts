import { INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { hash } from 'bcryptjs';
import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureApp } from 'src/app.setup';
import { ExpenseIntentExtractor } from 'src/modules/transaction-chat/expense-intent';
import { PrismaService } from 'src/shared/database/prisma.service';
import {
  GoogleOAuthAdapter,
  MICROSOFT_CONSUMER_TENANT_ID,
  MicrosoftOAuthAdapter,
  OAuthProfile,
  OAuthProviderRegistry,
} from './oauth.providers';
import { PasswordResetMailer, PasswordResetMessage } from './password-reset.mailer';

function extractCookieHeader(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const match = list.find(header => header.startsWith('fincheck_oauth_nonce='));
  if (!match) {
    throw new Error('Expected fincheck_oauth_nonce Set-Cookie header');
  }
  return match;
}

function cookiePair(setCookieHeader: string): string {
  return setCookieHeader.split(';')[0];
}

function cookieValue(setCookieHeader: string): string {
  return cookiePair(setCookieHeader).slice('fincheck_oauth_nonce='.length);
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split('.');
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
}

function makeUnsignedJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

describe('OAuth identity & signup hardening (H1, H2, M1)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let originalEnv: NodeJS.ProcessEnv;
  let testCaseIndex = 0;
  let testIp = '198.51.100.1';
  const sentMessages: PasswordResetMessage[] = [];
  const sendResetCode = vi.fn<PasswordResetMailer['sendResetCode']>();
  const googleExchange = vi.fn<() => Promise<OAuthProfile>>();
  const microsoftExchange = vi.fn<() => Promise<OAuthProfile>>();

  async function bootApp(
    envOverrides: Record<string, string | undefined> = {},
    options: { realMicrosoftExchange?: boolean } = {},
  ) {
    const databaseUrl = process.env.TEST_DATABASE_URL;
    if (!databaseUrl || new URL(databaseUrl).searchParams.get('schema') !== 'expense_chat_test') {
      throw new Error('Set TEST_DATABASE_URL to a disposable PostgreSQL database using schema expense_chat_test.');
    }

    const nextEnv: NodeJS.ProcessEnv = {
      ...originalEnv,
      DATABASE_URL: databaseUrl,
      JWT_SECRET: 'fincheck-hardening-test-secret',
      OAUTH_GOOGLE_CLIENT_ID: 'google-client-id',
      OAUTH_GOOGLE_CLIENT_SECRET: 'google-client-secret',
      OAUTH_MICROSOFT_CLIENT_ID: 'ms-client-id',
      OAUTH_MICROSOFT_CLIENT_SECRET: 'ms-client-secret',
      ENABLE_SWAGGER: 'false',
      THROTTLE_LIMIT: '1000',
    };
    delete nextEnv.OAUTH_MICROSOFT_TENANT;
    delete nextEnv.OAUTH_MICROSOFT_ALLOWED_TENANT_IDS;
    for (const [key, val] of Object.entries(envOverrides)) {
      if (val === undefined) {
        delete nextEnv[key];
      } else {
        nextEnv[key] = val;
      }
    }
    process.env = nextEnv;

    const { AppModule } = await import('src/app.module');
    const googleAdapter = new GoogleOAuthAdapter(process.env);
    googleAdapter.exchangeCode = googleExchange as GoogleOAuthAdapter['exchangeCode'];
    const microsoftAdapter = new MicrosoftOAuthAdapter(process.env);
    if (!options.realMicrosoftExchange) {
      microsoftAdapter.exchangeCode = microsoftExchange as MicrosoftOAuthAdapter['exchangeCode'];
    }

    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ExpenseIntentExtractor)
      .useValue({ async extract() { throw new Error('Disabled'); } })
      .overrideProvider(PasswordResetMailer)
      .useValue({ sendResetCode })
      .overrideProvider(OAuthProviderRegistry)
      .useValue(new OAuthProviderRegistry([googleAdapter, microsoftAdapter]))
      .compile();

    const instance = mod.createNestApplication();
    configureApp(instance, process.env);
    await instance.init();
    return { instance, db: instance.get(PrismaService) };
  }

  beforeAll(async () => {
    originalEnv = { ...process.env };
    const booted = await bootApp();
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
    testIp = `198.51.110.${testCaseIndex}`;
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
    await prisma.accountDeletionCode.deleteMany();
    await prisma.user.deleteMany();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('resolves every auth path to one normalized email row', async () => {
    const rawEmail = '  Victim@X.com ';
    const normalized = 'victim@x.com';
    const password = 'Password@123';

    // Invalid email after trim -> 400
    await request(app.getHttpServer())
      .post('/auth/signup')
      .set('X-Forwarded-For', testIp)
      .send({ name: 'Bad', email: '   ', password })
      .expect(400);

    // Signup stores normalized email
    await request(app.getHttpServer())
      .post('/auth/signup')
      .set('X-Forwarded-For', testIp)
      .send({ name: 'Victim', email: rawEmail, password })
      .expect(201);

    const user = await prisma.user.findUniqueOrThrow({ where: { email: normalized } });
    expect(user.email).toBe(normalized);
    expect(sentMessages[0]?.to).toBe(normalized);

    // Case variant signup -> 409
    await request(app.getHttpServer())
      .post('/auth/signup')
      .set('X-Forwarded-For', testIp)
      .send({ name: 'Dup', email: 'VICTIM@x.com', password })
      .expect(409);

    // verify-email with mixed case
    const verifyCode = sentMessages[0]!.code;
    await request(app.getHttpServer())
      .post('/auth/verify-email')
      .set('X-Forwarded-For', testIp)
      .send({ email: 'ViCtIm@X.COM', code: verifyCode, password })
      .expect(200);

    // signin with uppercase
    await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email: 'VICTIM@X.COM', password })
      .expect(200);

    // forgot-password & reset-password with mixed case
    await request(app.getHttpServer())
      .post('/auth/forgot-password')
      .set('X-Forwarded-For', testIp)
      .send({ email: 'ViCtIm@x.com' })
      .expect(200);
    const resetMsg = sentMessages[sentMessages.length - 1]!;
    expect(resetMsg.to).toBe(normalized);

    const newPassword = 'NewPassword@123';
    await request(app.getHttpServer())
      .post('/auth/reset-password')
      .set('X-Forwarded-For', testIp)
      .send({ email: '  ViCtIm@x.com  ', code: resetMsg.code, password: newPassword })
      .expect(200);

    // otp/request -> otp/verify with mixed case
    await request(app.getHttpServer())
      .post('/auth/otp/request')
      .set('X-Forwarded-For', testIp)
      .send({ email: 'ViCtIm@x.com' })
      .expect(200);
    const otpMsg = sentMessages[sentMessages.length - 1]!;
    expect(otpMsg.to).toBe(normalized);

    const otpVerifyRes = await request(app.getHttpServer())
      .post('/auth/otp/verify')
      .set('X-Forwarded-For', testIp)
      .send({ email: 'VICTIM@x.com', code: otpMsg.code })
      .expect(200);
    expect(typeof otpVerifyRes.body.accessToken).toBe('string');

    // reactivate with mixed case
    await prisma.user.update({
      where: { id: user.id },
      data: {
        deletedAt: new Date(),
        scheduledPurgeAt: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
      },
    });
    await request(app.getHttpServer())
      .post('/auth/otp/request')
      .set('X-Forwarded-For', testIp)
      .send({ email: 'ViCtIm@x.com' })
      .expect(200);
    const reactivateCode = sentMessages[sentMessages.length - 1]!.code;
    await request(app.getHttpServer())
      .post('/auth/reactivate')
      .set('X-Forwarded-For', testIp)
      .send({ email: '  VICTIM@X.COM ', code: reactivateCode })
      .expect(200);

    // Direct DB write with un-normalized email fails with SQLSTATE 23514
    let rawWriteErr: unknown;
    try {
      await prisma.user.create({
        data: { name: 'Raw', email: 'Raw@X.com', password: null },
      });
    } catch (err) {
      rawWriteErr = err;
    }
    expect(rawWriteErr).toBeDefined();
    expect(String(rawWriteErr)).toContain('23514');
  });

  it('signup creates an unverified account, mails a verify_email code, and returns no token', async () => {
    const logSpy = vi.spyOn(Logger.prototype, 'log');
    const errSpy = vi.spyOn(Logger.prototype, 'error');

    const email = `signup-${randomUUID()}@x.com`;
    const res = await request(app.getHttpServer())
      .post('/auth/signup')
      .set('X-Forwarded-For', testIp)
      .send({ name: 'New User', email, password: 'Password@123' })
      .expect(201);

    expect(res.body).toEqual({ verificationRequired: true });
    expect(res.body.accessToken).toBeUndefined();

    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user.emailVerifiedAt).toBeNull();
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toMatchObject({
      to: email,
      purpose: 'verify_email',
    });
    expect(sentMessages[0].code).toMatch(/^\d{6}$/);

    const codes = await prisma.emailOtpCode.findMany({ where: { userId: user.id } });
    expect(codes).toHaveLength(1);
    expect(codes[0].consumedAt).toBeNull();

    // Observability: signup_verification_requested logged without email or code
    const loggedLines = logSpy.mock.calls.map(c => String(c[0]));
    expect(loggedLines.some(line => line.includes('signup_verification_requested') && line.includes('"delivered":true'))).toBe(true);
    expect(loggedLines.join('\n')).not.toContain(email);
    expect(loggedLines.join('\n')).not.toContain(sentMessages[0].code);

    // Mailer throws -> still 201, code row consumed, user exists
    const failEmail = `signup-mail-fail-${randomUUID()}@x.com`;
    sendResetCode.mockRejectedValueOnce(new Error('SMTP down'));
    const failRes = await request(app.getHttpServer())
      .post('/auth/signup')
      .set('X-Forwarded-For', testIp)
      .send({ name: 'Mail Fail', email: failEmail, password: 'Password@123' })
      .expect(201);
    expect(failRes.body).toEqual({ verificationRequired: true });
    const failUser = await prisma.user.findUniqueOrThrow({ where: { email: failEmail } });
    const failCodes = await prisma.emailOtpCode.findMany({ where: { userId: failUser.id } });
    expect(failCodes).toHaveLength(1);
    expect(failCodes[0].consumedAt).not.toBeNull();
    expect(errSpy.mock.calls.map(c => String(c[0])).some(line => line.includes('email_verification_delivery_failed'))).toBe(true);

    // 3rd, 4th, 5th signups from same IP succeed, 6th returns 429 and creates no user
    for (let i = 3; i <= 5; i += 1) {
      await request(app.getHttpServer())
        .post('/auth/signup')
        .set('X-Forwarded-For', testIp)
        .send({ name: `User ${i}`, email: `signup-rl-${i}-${randomUUID()}@x.com`, password: 'Password@123' })
        .expect(201);
    }
    const sixthEmail = `signup-rl-6-${randomUUID()}@x.com`;
    await request(app.getHttpServer())
      .post('/auth/signup')
      .set('X-Forwarded-For', testIp)
      .send({ name: 'User 6', email: sixthEmail, password: 'Password@123' })
      .expect(429);
    const sixthUser = await prisma.user.findUnique({ where: { email: sixthEmail } });
    expect(sixthUser).toBeNull();
  });

  it('signin reveals EMAIL_NOT_VERIFIED only after the correct password', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn');
    const email = `unverified-${randomUUID()}@x.com`;
    const password = 'CorrectPassword@123';
    await prisma.user.create({
      data: {
        name: 'Unverified',
        email,
        password: await hash(password, 12),
        emailVerifiedAt: null,
      },
    });

    // Wrong password -> 401 with no code field
    const wrongRes = await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email, password: 'WrongPassword@123' })
      .expect(401);
    expect(wrongRes.body.code).toBeUndefined();
    expect(sendResetCode).not.toHaveBeenCalled();

    // Correct password -> 403 EMAIL_NOT_VERIFIED, no mail sent
    const unverifiedRes = await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email, password })
      .expect(403);
    expect(unverifiedRes.body.code).toBe('EMAIL_NOT_VERIFIED');
    expect(sendResetCode).not.toHaveBeenCalled();
    const warned = warnSpy.mock.calls.map(c => String(c[0]));
    expect(warned.some(line => line.includes('signin_rejected_unverified'))).toBe(true);
    expect(warned.join('\n')).not.toContain(password);

    // Purge-expired unverified user -> 403 ACCOUNT_PENDING_DELETION (purge check runs first)
    await prisma.user.update({
      where: { email },
      data: {
        deletedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
        scheduledPurgeAt: new Date(Date.now() - 1000),
      },
    });
    const purgedRes = await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email, password })
      .expect(403);
    expect(purgedRes.body.code).toBe('ACCOUNT_PENDING_DELETION');
  });

  it('verify-email requires the latest code and the current password', async () => {
    const email = `verify-${randomUUID()}@x.com`;
    const password = 'VerifyPass@123';

    await request(app.getHttpServer())
      .post('/auth/signup')
      .set('X-Forwarded-For', testIp)
      .send({ name: 'Verify User', email, password })
      .expect(201);
    const code = sentMessages[0]!.code;
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });

    // Valid code + wrong password -> 400 and attempts becomes 1
    await request(app.getHttpServer())
      .post('/auth/verify-email')
      .set('X-Forwarded-For', testIp)
      .send({ email, code, password: 'WrongPassword@123' })
      .expect(400);
    const afterWrong = await prisma.emailOtpCode.findFirstOrThrow({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
    });
    expect(afterWrong.attempts).toBe(1);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerifiedAt).toBeNull();

    // Valid code + correct password -> 200 { accessToken }, passes /users/me, emailVerifiedAt set, code consumed
    const okRes = await request(app.getHttpServer())
      .post('/auth/verify-email')
      .set('X-Forwarded-For', testIp)
      .send({ email, code, password })
      .expect(200);
    expect(typeof okRes.body.accessToken).toBe('string');

    await request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${okRes.body.accessToken as string}`)
      .expect(200);

    const verifiedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(verifiedUser.emailVerifiedAt).not.toBeNull();
    const consumedCode = await prisma.emailOtpCode.findUniqueOrThrow({ where: { id: afterWrong.id } });
    expect(consumedCode.consumedAt).not.toBeNull();

    // Replay same code -> 400
    await request(app.getHttpServer())
      .post('/auth/verify-email')
      .set('X-Forwarded-For', testIp)
      .send({ email, code, password })
      .expect(400);

    // After verification, signin -> 200
    await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email, password })
      .expect(200);

    // Five wrong attempts lock the code
    const lockIp = `198.51.111.${testCaseIndex}`;
    const lockEmail = `lock-${randomUUID()}@x.com`;
    await request(app.getHttpServer())
      .post('/auth/signup')
      .set('X-Forwarded-For', lockIp)
      .send({ name: 'Lock User', email: lockEmail, password })
      .expect(201);
    const lockCode = sentMessages[sentMessages.length - 1]!.code;
    for (let i = 0; i < 5; i += 1) {
      await request(app.getHttpServer())
        .post('/auth/verify-email')
        .set('X-Forwarded-For', lockIp)
        .send({ email: lockEmail, code: lockCode, password: 'WrongPassword@123' })
        .expect(400);
    }
    await request(app.getHttpServer())
      .post('/auth/verify-email')
      .set('X-Forwarded-For', lockIp)
      .send({ email: lockEmail, code: lockCode, password })
      .expect(400);

    // Purge-expired user -> 403 ACCOUNT_PENDING_DELETION
    const purgeIp = `198.51.112.${testCaseIndex}`;
    const purgeEmail = `purge-${randomUUID()}@x.com`;
    await request(app.getHttpServer())
      .post('/auth/signup')
      .set('X-Forwarded-For', purgeIp)
      .send({ name: 'Purge User', email: purgeEmail, password })
      .expect(201);
    const purgeCode = sentMessages[sentMessages.length - 1]!.code;
    await prisma.user.update({
      where: { email: purgeEmail },
      data: {
        deletedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
        scheduledPurgeAt: new Date(Date.now() - 1000),
      },
    });
    const purgeRes = await request(app.getHttpServer())
      .post('/auth/verify-email')
      .set('X-Forwarded-For', purgeIp)
      .send({ email: purgeEmail, code: purgeCode, password })
      .expect(403);
    expect(purgeRes.body.code).toBe('ACCOUNT_PENDING_DELETION');

    // 11th verify-email call from one IP -> 429
    const rlIp = `198.51.113.${testCaseIndex}`;
    for (let i = 0; i < 10; i += 1) {
      await request(app.getHttpServer())
        .post('/auth/verify-email')
        .set('X-Forwarded-For', rlIp)
        .send({ email: `rl-${i}@x.com`, code: '000000', password })
        .expect(400);
    }
    await request(app.getHttpServer())
      .post('/auth/verify-email')
      .set('X-Forwarded-For', rlIp)
      .send({ email: 'rl-11@x.com', code: '000000', password })
      .expect(429);
  });

  it('attacker-chosen password on a squatted email never yields a session', async () => {
    const email = `victim-prehijack-${randomUUID()}@x.com`;
    const attackerPass = 'Attacker@123';
    const victimPass = 'Victim@123';

    // 1. Attacker signs up victim's email with attacker's password
    await request(app.getHttpServer())
      .post('/auth/signup')
      .set('X-Forwarded-For', testIp)
      .send({ name: 'Squatter', email, password: attackerPass })
      .expect(201);

    // 2. Victim runs otp/request + otp/verify -> 200 token, emailVerifiedAt still null
    await request(app.getHttpServer())
      .post('/auth/otp/request')
      .set('X-Forwarded-For', testIp)
      .send({ email })
      .expect(200);
    const otpCode = sentMessages[sentMessages.length - 1]!.code;
    const otpRes = await request(app.getHttpServer())
      .post('/auth/otp/verify')
      .set('X-Forwarded-For', testIp)
      .send({ email, code: otpCode })
      .expect(200);
    expect(typeof otpRes.body.accessToken).toBe('string');
    const afterOtp = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(afterOtp.emailVerifiedAt).toBeNull();

    // 3. Attacker's signin -> 403 EMAIL_NOT_VERIFIED; guessed verify-email -> 400
    const attackerSignin = await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email, password: attackerPass })
      .expect(403);
    expect(attackerSignin.body.code).toBe('EMAIL_NOT_VERIFIED');

    await request(app.getHttpServer())
      .post('/auth/verify-email')
      .set('X-Forwarded-For', testIp)
      .send({ email, code: '999999', password: attackerPass })
      .expect(400);

    // 4. Victim runs forgot-password + reset-password -> 200, emailVerifiedAt set, tokenVersion incremented
    const prevVersion = afterOtp.tokenVersion;
    await request(app.getHttpServer())
      .post('/auth/forgot-password')
      .set('X-Forwarded-For', testIp)
      .send({ email })
      .expect(200);
    const resetCode = sentMessages[sentMessages.length - 1]!.code;
    await request(app.getHttpServer())
      .post('/auth/reset-password')
      .set('X-Forwarded-For', testIp)
      .send({ email, code: resetCode, password: victimPass })
      .expect(200);
    const afterReset = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(afterReset.emailVerifiedAt).not.toBeNull();
    expect(afterReset.tokenVersion).toBe(prevVersion + 1);

    // 5. Attacker's signin -> 401; victim's signin -> 200
    await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email, password: attackerPass })
      .expect(401);
    await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email, password: victimPass })
      .expect(200);
  });

  it('pins the Microsoft tenant and disables common without an allowlist', async () => {
    // Default tenant (unset) -> /consumers/oauth2/v2.0/authorize
    const defaultAdapter = new MicrosoftOAuthAdapter({
      OAUTH_MICROSOFT_CLIENT_ID: 'ms-client-id',
      OAUTH_MICROSOFT_CLIENT_SECRET: 'ms-client-secret',
    });
    expect(defaultAdapter.isConfigured()).toBe(true);
    const authUrl = new URL(
      defaultAdapter.buildAuthorizationUrl({
        state: 's',
        codeChallenge: 'c',
        redirectUri: 'http://localhost:5173/oauth/callback/microsoft',
      }),
    );
    expect(authUrl.pathname).toBe('/consumers/oauth2/v2.0/authorize');

    // common without allowlist -> disabled
    const commonDisabled = new MicrosoftOAuthAdapter({
      OAUTH_MICROSOFT_CLIENT_ID: 'ms-client-id',
      OAUTH_MICROSOFT_CLIENT_SECRET: 'ms-client-secret',
      OAUTH_MICROSOFT_TENANT: 'common',
    });
    expect(commonDisabled.isConfigured()).toBe(false);

    const commonApp = await bootApp({
      OAUTH_MICROSOFT_TENANT: 'common',
      OAUTH_MICROSOFT_ALLOWED_TENANT_IDS: '',
    });
    try {
      const providersRes = await request(commonApp.instance.getHttpServer()).get('/auth/providers').expect(200);
      expect(providersRes.body.oauth).toEqual(['google']);
      await request(commonApp.instance.getHttpServer())
        .get('/auth/oauth/microsoft/start')
        .query({ redirectUri: 'http://localhost:5173/oauth/callback/microsoft' })
        .expect(503);
    } finally {
      await commonApp.instance.close();
    }

    // common WITH allowlist -> configured
    const commonAllowed = new MicrosoftOAuthAdapter({
      OAUTH_MICROSOFT_CLIENT_ID: 'ms-client-id',
      OAUTH_MICROSOFT_CLIENT_SECRET: 'ms-client-secret',
      OAUTH_MICROSOFT_TENANT: 'common',
      OAUTH_MICROSOFT_ALLOWED_TENANT_IDS: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    });
    expect(commonAllowed.isConfigured()).toBe(true);

    // Real MicrosoftOAuthAdapter.exchangeCode with foreign tid -> 503, no DB writes
    const realMsApp = await bootApp({}, { realMicrosoftExchange: true });
    try {
      const usersBefore = await prisma.user.count();
      const oauthBefore = await prisma.oAuthAccount.count();

      const redirectUri = 'http://localhost:5173/oauth/callback/microsoft';
      const startRes = await request(realMsApp.instance.getHttpServer())
        .get('/auth/oauth/microsoft/start')
        .query({ redirectUri })
        .expect(200);
      const state = new URL(startRes.body.authorizationUrl as string).searchParams.get('state')!;
      const cookie = cookiePair(extractCookieHeader(startRes));

      const foreignTid = 'deadbeef-dead-beef-dead-beefdeadbeef';
      const badIdToken = makeUnsignedJwt({
        sub: 'ms-foreign-sub',
        tid: foreignTid,
        iss: `https://login.microsoftonline.com/${foreignTid}/v2.0`,
        aud: 'ms-client-id',
        exp: Math.floor(Date.now() / 1000) + 600,
        email: 'victim@x.com',
        xms_edov: true,
      });

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ id_token: badIdToken }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      );

      await request(realMsApp.instance.getHttpServer())
        .post('/auth/oauth/microsoft/callback')
        .set('Cookie', cookie)
        .send({ code: 'ms-code', state, redirectUri })
        .expect(503);

      expect(await prisma.user.count()).toBe(usersBefore);
      expect(await prisma.oAuthAccount.count()).toBe(oauthBefore);
    } finally {
      await realMsApp.instance.close();
    }
  });

  it('never attaches a social identity to a pre-existing account by email', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn');
    const variants = [
      { label: 'verified-password', password: 'Password@123', emailVerifiedAt: new Date(), withGoogle: false },
      { label: 'unverified-password', password: 'Password@123', emailVerifiedAt: null, withGoogle: false },
      { label: 'oauth-only-google', password: null, emailVerifiedAt: new Date(), withGoogle: true },
    ] as const;

    for (const variant of variants) {
      const email = `victim-${variant.label}-${randomUUID()}@x.com`;
      const hashedPw = variant.password ? await hash(variant.password, 12) : null;
      const user = await prisma.user.create({
        data: {
          name: variant.label,
          email,
          password: hashedPw,
          emailVerifiedAt: variant.emailVerifiedAt,
          ...(variant.withGoogle
            ? {
                oauthAccounts: {
                  create: { provider: 'google', providerAccountId: `google-existing-${randomUUID()}` },
                },
              }
            : {}),
        },
      });
      const oauthBefore = await prisma.oAuthAccount.count({ where: { userId: user.id } });

      const msRedirect = 'http://localhost:5173/oauth/callback/microsoft';
      const msStart = await request(app.getHttpServer())
        .get('/auth/oauth/microsoft/start')
        .query({ redirectUri: msRedirect })
        .expect(200);
      const msState = new URL(msStart.body.authorizationUrl as string).searchParams.get('state')!;
      const msCookie = cookiePair(extractCookieHeader(msStart));

      microsoftExchange.mockResolvedValueOnce({
        providerAccountId: `ms-unlinked-${randomUUID()}`,
        verifiedEmail: email,
        name: 'Attacker',
      });

      const res = await request(app.getHttpServer())
        .post('/auth/oauth/microsoft/callback')
        .set('Cookie', msCookie)
        .send({ code: 'ms-code', state: msState, redirectUri: msRedirect })
        .expect(409);

      expect(res.body.code).toBe('OAUTH_ACCOUNT_EXISTS');
      expect(await prisma.oAuthAccount.count({ where: { userId: user.id } })).toBe(oauthBefore);
      const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(after.password).toBe(hashedPw);
      expect(after.tokenVersion).toBe(user.tokenVersion);

      // Repeat with Google and normalized email derived from uppercase
      const gRedirect = 'http://localhost:5173/oauth/callback/google';
      const gStart = await request(app.getHttpServer())
        .get('/auth/oauth/google/start')
        .query({ redirectUri: gRedirect })
        .expect(200);
      const gState = new URL(gStart.body.authorizationUrl as string).searchParams.get('state')!;
      const gCookie = cookiePair(extractCookieHeader(gStart));

      googleExchange.mockResolvedValueOnce({
        providerAccountId: `google-unlinked-${randomUUID()}`,
        verifiedEmail: email.toLowerCase(),
        name: 'Attacker',
      });

      const gRes = await request(app.getHttpServer())
        .post('/auth/oauth/google/callback')
        .set('Cookie', gCookie)
        .send({ code: 'g-code', state: gState, redirectUri: gRedirect })
        .expect(409);
      expect(gRes.body.code).toBe('OAUTH_ACCOUNT_EXISTS');
    }

    const warned = warnSpy.mock.calls.map(c => String(c[0]));
    expect(warned.some(line => line.includes('oauth_login_rejected_existing_account'))).toBe(true);
    expect(warned.join('\n')).not.toContain('@x.com');
  });

  it('signs in by link first, requires verified email only for new accounts, and maps create races to 409', async () => {
    const msRedirect = 'http://localhost:5173/oauth/callback/microsoft';

    // (a) Linked Microsoft sub with verifiedEmail: null -> 200
    const linkedEmail = `linked-${randomUUID()}@x.com`;
    const linkedSub = `ms-linked-${randomUUID()}`;
    const linkedUser = await prisma.user.create({
      data: {
        name: 'Linked User',
        email: linkedEmail,
        password: null,
        emailVerifiedAt: new Date(),
        oauthAccounts: { create: { provider: 'microsoft', providerAccountId: linkedSub } },
      },
    });
    const startA = await request(app.getHttpServer())
      .get('/auth/oauth/microsoft/start')
      .query({ redirectUri: msRedirect })
      .expect(200);
    microsoftExchange.mockResolvedValueOnce({
      providerAccountId: linkedSub,
      verifiedEmail: null,
      name: 'Linked User',
    });
    const cbA = await request(app.getHttpServer())
      .post('/auth/oauth/microsoft/callback')
      .set('Cookie', cookiePair(extractCookieHeader(startA)))
      .send({
        code: 'c-a',
        state: new URL(startA.body.authorizationUrl as string).searchParams.get('state')!,
        redirectUri: msRedirect,
      })
      .expect(200);
    const meA = await request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${cbA.body.accessToken as string}`)
      .expect(200);
    expect(meA.body.email).toBe(linkedEmail);

    // (b) Unlinked sub with verifiedEmail: null -> 400, no rows written
    const usersBeforeB = await prisma.user.count();
    const startB = await request(app.getHttpServer())
      .get('/auth/oauth/microsoft/start')
      .query({ redirectUri: msRedirect })
      .expect(200);
    microsoftExchange.mockResolvedValueOnce({
      providerAccountId: `ms-unlinked-no-email-${randomUUID()}`,
      verifiedEmail: null,
      name: 'No Email',
    });
    const cbB = await request(app.getHttpServer())
      .post('/auth/oauth/microsoft/callback')
      .set('Cookie', cookiePair(extractCookieHeader(startB)))
      .send({
        code: 'c-b',
        state: new URL(startB.body.authorizationUrl as string).searchParams.get('state')!,
        redirectUri: msRedirect,
      })
      .expect(400);
    expect(cbB.body.message).toBe('Verified email is required for social sign-in.');
    expect(await prisma.user.count()).toBe(usersBeforeB);

    // (c) Unlinked sub with new verified email -> 200, password null, emailVerifiedAt set, 1 link
    const newEmail = `new-oauth-${randomUUID()}@x.com`;
    const newSub = `ms-new-${randomUUID()}`;
    const startC = await request(app.getHttpServer())
      .get('/auth/oauth/microsoft/start')
      .query({ redirectUri: msRedirect })
      .expect(200);
    microsoftExchange.mockResolvedValueOnce({
      providerAccountId: newSub,
      verifiedEmail: newEmail,
      name: 'Brand New',
    });
    await request(app.getHttpServer())
      .post('/auth/oauth/microsoft/callback')
      .set('Cookie', cookiePair(extractCookieHeader(startC)))
      .send({
        code: 'c-c',
        state: new URL(startC.body.authorizationUrl as string).searchParams.get('state')!,
        redirectUri: msRedirect,
      })
      .expect(200);
    const createdC = await prisma.user.findUniqueOrThrow({
      where: { email: newEmail },
      include: { oauthAccounts: true },
    });
    expect(createdC.password).toBeNull();
    expect(createdC.emailVerifiedAt).not.toBeNull();
    expect(createdC.oauthAccounts).toHaveLength(1);
    expect(linkedUser.id).not.toBe(createdC.id);

    // (d) Concurrent callbacks for two different unlinked subs with the same new email -> one 200 and one 409
    const raceEmail = `race-${randomUUID()}@x.com`;
    const startR1 = await request(app.getHttpServer())
      .get('/auth/oauth/microsoft/start')
      .query({ redirectUri: msRedirect })
      .expect(200);
    const startR2 = await request(app.getHttpServer())
      .get('/auth/oauth/microsoft/start')
      .query({ redirectUri: msRedirect })
      .expect(200);
    microsoftExchange
      .mockResolvedValueOnce({ providerAccountId: `ms-race-1-${randomUUID()}`, verifiedEmail: raceEmail, name: 'Race 1' })
      .mockResolvedValueOnce({ providerAccountId: `ms-race-2-${randomUUID()}`, verifiedEmail: raceEmail, name: 'Race 2' });

    const [resR1, resR2] = await Promise.all([
      request(app.getHttpServer())
        .post('/auth/oauth/microsoft/callback')
        .set('Cookie', cookiePair(extractCookieHeader(startR1)))
        .send({
          code: 'r1',
          state: new URL(startR1.body.authorizationUrl as string).searchParams.get('state')!,
          redirectUri: msRedirect,
        }),
      request(app.getHttpServer())
        .post('/auth/oauth/microsoft/callback')
        .set('Cookie', cookiePair(extractCookieHeader(startR2)))
        .send({
          code: 'r2',
          state: new URL(startR2.body.authorizationUrl as string).searchParams.get('state')!,
          redirectUri: msRedirect,
        }),
    ]);

    const statuses = [resR1.status, resR2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    const conflictRes = resR1.status === 409 ? resR1 : resR2;
    expect(conflictRes.body.code).toBe('OAUTH_ACCOUNT_EXISTS');
    expect(await prisma.user.count({ where: { email: raceEmail } })).toBe(1);
  });

  it('binds login state to an HttpOnly SameSite=Lax nonce cookie', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn');
    const redirectUri = 'http://localhost:5173/oauth/callback/google';

    const start1 = await request(app.getHttpServer())
      .get('/auth/oauth/google/start')
      .query({ redirectUri })
      .expect(200);
    const setCookie1 = extractCookieHeader(start1);
    expect(setCookie1).toMatch(
      /^fincheck_oauth_nonce=[A-Za-z0-9_-]{43}; Max-Age=600; Path=\/auth\/oauth; HttpOnly; SameSite=Lax$/,
    );

    const state1 = new URL(start1.body.authorizationUrl as string).searchParams.get('state')!;
    const nonce1 = cookieValue(setCookie1);
    const decodedState = decodeJwtPayload(state1);
    const expectedHash = createHash('sha256').update(nonce1).digest('base64url');
    expect(decodedState.nonceHash).toBe(expectedHash);

    // Callback with no cookie -> 400, 0 exchange calls, cookie cleared
    const noCookieRes = await request(app.getHttpServer())
      .post('/auth/oauth/google/callback')
      .send({ code: 'c1', state: state1, redirectUri })
      .expect(400);
    expect(noCookieRes.body.message).toBe('Invalid or expired OAuth state.');
    expect(googleExchange).toHaveBeenCalledTimes(0);
    expect(extractCookieHeader(noCookieRes)).toContain('Max-Age=0');

    // Callback with cookie from a second start -> 400, 0 exchange calls, cookie cleared
    const start2 = await request(app.getHttpServer())
      .get('/auth/oauth/google/start')
      .query({ redirectUri })
      .expect(200);
    const setCookie2 = extractCookieHeader(start2);
    const mismatchRes = await request(app.getHttpServer())
      .post('/auth/oauth/google/callback')
      .set('Cookie', cookiePair(setCookie2))
      .send({ code: 'c2', state: state1, redirectUri })
      .expect(400);
    expect(mismatchRes.body.message).toBe('Invalid or expired OAuth state.');
    expect(googleExchange).toHaveBeenCalledTimes(0);
    expect(extractCookieHeader(mismatchRes)).toContain('Max-Age=0');

    // Callback with matching cookie -> 200, cookie cleared
    googleExchange.mockResolvedValueOnce({
      providerAccountId: `google-nonce-${randomUUID()}`,
      verifiedEmail: `nonce-${randomUUID()}@x.com`,
      name: 'Nonce User',
    });
    const okRes = await request(app.getHttpServer())
      .post('/auth/oauth/google/callback')
      .set('Cookie', cookiePair(setCookie1))
      .send({ code: 'c3', state: state1, redirectUri })
      .expect(200);
    expect(typeof okRes.body.accessToken).toBe('string');
    expect(extractCookieHeader(okRes)).toContain('Max-Age=0');

    // Observability: oauth_state_rejected logged with reason, never logging state or nonce
    const warned = warnSpy.mock.calls.map(c => String(c[0]));
    expect(warned.some(line => line.includes('oauth_state_rejected') && line.includes('nonce_missing'))).toBe(true);
    expect(warned.some(line => line.includes('oauth_state_rejected') && line.includes('nonce_mismatch'))).toBe(true);
    expect(warned.join('\n')).not.toContain(nonce1);
    expect(warned.join('\n')).not.toContain(state1);

    // With TRUST_PROXY=1 and X-Forwarded-Proto: https -> cookie includes Secure
    const proxyApp = await bootApp({ TRUST_PROXY: '1' });
    try {
      const httpsStart = await request(proxyApp.instance.getHttpServer())
        .get('/auth/oauth/google/start')
        .set('X-Forwarded-Proto', 'https')
        .query({ redirectUri })
        .expect(200);
      const secureCookie = extractCookieHeader(httpsStart);
      expect(secureCookie).toContain('; Secure');
      expect(secureCookie).toContain('HttpOnly');
      expect(secureCookie).toContain('SameSite=Lax');
      expect(secureCookie).toContain('Path=/auth/oauth');
      expect(secureCookie).toContain('Max-Age=600');
    } finally {
      await proxyApp.instance.close();
    }
  });

  it('clears fincheck_oauth_nonce cookie even on 400 validation errors and 401 unauthenticated link callbacks', async () => {
    const malformedPublic = await request(app.getHttpServer())
      .post('/auth/oauth/google/callback')
      .set('Cookie', 'fincheck_oauth_nonce=stale-nonce')
      .send({})
      .expect(400);
    expect(extractCookieHeader(malformedPublic)).toContain('fincheck_oauth_nonce=; Max-Age=0');

    const unauthLink = await request(app.getHttpServer())
      .post('/auth/oauth/google/link/callback')
      .set('Cookie', 'fincheck_oauth_nonce=stale-nonce')
      .send({ code: 'c', state: 's', redirectUri: 'http://localhost:5173/oauth/callback/google/link' })
      .expect(401);
    expect(extractCookieHeader(unauthLink)).toContain('fincheck_oauth_nonce=; Max-Age=0');
  });

  it('rolls back verify-email changes when account is purge-expired', async () => {
    const email = `purged-verify-${randomUUID()}@x.com`;
    const password = 'UserPass@123';

    await request(app.getHttpServer())
      .post('/auth/signup')
      .set('X-Forwarded-For', testIp)
      .send({ name: 'Purged', email, password })
      .expect(201);

    const code = sentMessages[sentMessages.length - 1]!.code;
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    await prisma.user.update({
      where: { id: user.id },
      data: {
        deletedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
        scheduledPurgeAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
      },
    });

    try {
      await request(app.getHttpServer())
        .post('/auth/verify-email')
        .set('X-Forwarded-For', testIp)
        .send({ email, code, password })
        .expect(403);

      const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(after.emailVerifiedAt).toBeNull();
      const otpRow = await prisma.emailOtpCode.findFirstOrThrow({
        where: { userId: user.id },
        orderBy: { createdAt: 'desc' },
      });
      expect(otpRow.consumedAt).toBeNull();
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });
});
