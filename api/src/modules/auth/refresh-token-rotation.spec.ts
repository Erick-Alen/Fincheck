import { INestApplication, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { hash } from 'bcryptjs';
import * as crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureApp } from 'src/app.setup';
import { ExpenseIntentExtractor } from 'src/modules/transaction-chat/expense-intent';
import { PrismaService } from 'src/shared/database/prisma.service';
import {
  GoogleOAuthAdapter,
  OAuthProfile,
  OAuthProviderRegistry,
} from './oauth.providers';
import { PasswordResetMailer, PasswordResetMessage } from './password-reset.mailer';
import { hashRefreshToken } from './refresh-token.service';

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

describe('Refresh token rotation, reuse detection, CSRF & signout', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwtService: JwtService;
  let originalEnv: NodeJS.ProcessEnv;
  let testCaseIndex = 0;
  let testIp = '198.51.110.1';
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
      ALLOWED_ORIGINS: 'http://localhost:5173,http://127.0.0.1:4173',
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
    jwtService = app.get(JwtService);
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

  async function createVerifiedUser(email: string, password = 'Password@123') {
    return prisma.user.create({
      data: {
        name: email.split('@')[0],
        email,
        password: await hash(password, 10),
        emailVerifiedAt: new Date(),
      },
    });
  }

  async function signInUser(email: string, password = 'Password@123', ip = testIp) {
    const res = await request(app.getHttpServer())
      .post('/auth/signin')
      .set('X-Forwarded-For', ip)
      .send({ email, password })
      .expect(200);
    const cookieHeader = findCookieHeader(res, 'fincheck_refresh_token');
    expect(cookieHeader).toBeDefined();
    return {
      accessToken: res.body.accessToken as string,
      refreshToken: extractCookieValue(cookieHeader!),
      cookieHeader: cookieHeader!,
    };
  }

  it('issues 15m access tokens with authTime and HttpOnly refresh cookies across all login paths', async () => {
    const capturedLogs: string[] = [];
    const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation((msg: unknown) => {
      capturedLogs.push(String(msg));
    });
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation((msg: unknown) => {
      capturedLogs.push(String(msg));
    });

    try {
      const secretsToCheck: string[] = [];

      const verifySessionResponse = async (
        res: request.Response,
        expectSecure: boolean,
      ) => {
        const accessToken = res.body.accessToken as string;
        expect(typeof accessToken).toBe('string');
        const decoded = jwtService.decode(accessToken) as {
          sub: string;
          iat: number;
          exp: number;
          authTime: number;
        };
        expect(decoded.exp - decoded.iat).toBe(900);
        expect(typeof decoded.authTime).toBe('number');

        const cookieHeader = findCookieHeader(res, 'fincheck_refresh_token');
        expect(cookieHeader).toBeDefined();
        const rawCookie = extractCookieValue(cookieHeader!);
        expect(rawCookie).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(cookieHeader).toContain('Path=/auth');
        expect(cookieHeader).toContain('HttpOnly');
        expect(cookieHeader).toContain('SameSite=Lax');
        expect(cookieHeader).toMatch(/Max-Age=604[78]\d{2}/);
        if (expectSecure) {
          expect(cookieHeader).toContain('; Secure');
        } else {
          expect(cookieHeader).not.toContain('; Secure');
        }

        const expectedHash = hashRefreshToken(rawCookie);
        const dbRow = await prisma.refreshToken.findUnique({ where: { tokenHash: expectedHash } });
        expect(dbRow).not.toBeNull();
        expect(dbRow!.revokedAt).toBeNull();
        expect(dbRow!.replacedById).toBeNull();
        expect(dbRow!.tokenHash).not.toBe(rawCookie);

        secretsToCheck.push(accessToken, rawCookie, expectedHash);
        return { accessToken, rawCookie, dbRow: dbRow! };
      };

      // 1. POST /auth/signin (HTTP + HTTPS via X-Forwarded-Proto)
      await createVerifiedUser('signin-user@example.com');
      const signinHttp = await request(app.getHttpServer())
        .post('/auth/signin')
        .set('X-Forwarded-For', '198.51.111.1')
        .send({ email: 'signin-user@example.com', password: 'Password@123' })
        .expect(200);
      await verifySessionResponse(signinHttp, false);

      const signinHttps = await request(app.getHttpServer())
        .post('/auth/signin')
        .set('X-Forwarded-For', '198.51.111.2')
        .set('X-Forwarded-Proto', 'https')
        .send({ email: 'signin-user@example.com', password: 'Password@123' })
        .expect(200);
      await verifySessionResponse(signinHttps, true);

      // 2. POST /auth/verify-email
      await request(app.getHttpServer())
        .post('/auth/signup')
        .set('X-Forwarded-For', '198.51.111.3')
        .send({ name: 'Verify User', email: 'verify-user@example.com', password: 'Password@123' })
        .expect(201);
      const verifyCode = sentMessages.find(m => m.to === 'verify-user@example.com')?.code;
      expect(verifyCode).toBeDefined();
      const verifyRes = await request(app.getHttpServer())
        .post('/auth/verify-email')
        .set('X-Forwarded-For', '198.51.111.3')
        .send({ email: 'verify-user@example.com', code: verifyCode, password: 'Password@123' })
        .expect(200);
      await verifySessionResponse(verifyRes, false);

      // 3. POST /auth/oauth/google/callback
      const startRes = await request(app.getHttpServer())
        .get('/auth/oauth/google/start')
        .query({ redirectUri: 'http://localhost:5173/oauth/callback/google' })
        .expect(200);
      const nonceCookie = findCookieHeader(startRes, 'fincheck_oauth_nonce')!.split(';')[0];
      const state = new URL(startRes.body.authorizationUrl).searchParams.get('state')!;
      googleExchange.mockResolvedValueOnce({
        providerAccountId: 'google-s1-1',
        verifiedEmail: 'oauth-s1@example.com',
        name: 'OAuth S1',
      });
      const oauthRes = await request(app.getHttpServer())
        .post('/auth/oauth/google/callback')
        .set('Cookie', nonceCookie)
        .send({ code: 'auth-code', state, redirectUri: 'http://localhost:5173/oauth/callback/google' })
        .expect(200);
      await verifySessionResponse(oauthRes, false);

      // 4. POST /auth/otp/verify
      await createVerifiedUser('otp-user@example.com');
      await request(app.getHttpServer())
        .post('/auth/otp/request')
        .set('X-Forwarded-For', '198.51.111.4')
        .send({ email: 'otp-user@example.com' })
        .expect(200);
      const otpCode = sentMessages.find(m => m.to === 'otp-user@example.com')?.code;
      const otpRes = await request(app.getHttpServer())
        .post('/auth/otp/verify')
        .set('X-Forwarded-For', '198.51.111.4')
        .send({ email: 'otp-user@example.com', code: otpCode })
        .expect(200);
      await verifySessionResponse(otpRes, false);

      // 5. POST /auth/reactivate
      const deletedUser = await prisma.user.create({
        data: {
          name: 'Deleted User',
          email: 'reactivate-user@example.com',
          password: await hash('Password@123', 10),
          emailVerifiedAt: new Date(),
          deletedAt: new Date(Date.now() - 86_400_000),
          scheduledPurgeAt: new Date(Date.now() + 29 * 86_400_000),
        },
      });
      expect(deletedUser.id).toBeDefined();
      await request(app.getHttpServer())
        .post('/auth/otp/request')
        .set('X-Forwarded-For', '198.51.111.5')
        .send({ email: 'reactivate-user@example.com' })
        .expect(200);
      const reactivateCode = sentMessages.find(m => m.to === 'reactivate-user@example.com')?.code;
      const reactivateRes = await request(app.getHttpServer())
        .post('/auth/reactivate')
        .set('X-Forwarded-For', '198.51.111.5')
        .send({ email: 'reactivate-user@example.com', code: reactivateCode })
        .expect(200);
      await verifySessionResponse(reactivateRes, false);

      // Verify structured logs never leak secrets
      const combinedLogs = capturedLogs.join('\n');
      expect(combinedLogs).toContain('session_issued');
      for (const secret of secretsToCheck) {
        expect(combinedLogs).not.toContain(secret);
      }
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('preserves both nonce clear and refresh set-cookie headers on OAuth callback', async () => {
    const startRes = await request(app.getHttpServer())
      .get('/auth/oauth/google/start')
      .query({ redirectUri: 'http://localhost:5173/oauth/callback/google' })
      .expect(200);
    const nonceCookie = findCookieHeader(startRes, 'fincheck_oauth_nonce')!.split(';')[0];
    const state = new URL(startRes.body.authorizationUrl).searchParams.get('state')!;
    googleExchange.mockResolvedValueOnce({
      providerAccountId: 'google-dual-cookie',
      verifiedEmail: 'dual-cookie@example.com',
      name: 'Dual Cookie',
    });

    const callbackRes = await request(app.getHttpServer())
      .post('/auth/oauth/google/callback')
      .set('Cookie', nonceCookie)
      .send({ code: 'dual-code', state, redirectUri: 'http://localhost:5173/oauth/callback/google' })
      .expect(200);

    const cookies = getSetCookies(callbackRes);
    const nonceClear = cookies.filter(c => c.startsWith('fincheck_oauth_nonce='));
    const refreshSet = cookies.filter(c => c.startsWith('fincheck_refresh_token='));

    expect(nonceClear).toHaveLength(1);
    expect(nonceClear[0]).toContain('fincheck_oauth_nonce=;');
    expect(nonceClear[0]).toContain('Max-Age=0');
    expect(nonceClear[0]).toContain('Path=/auth/oauth');

    expect(refreshSet).toHaveLength(1);
    expect(extractCookieValue(refreshSet[0])).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(refreshSet[0]).toContain('Path=/auth');
    expect(refreshSet[0]).toContain('HttpOnly');
    expect(refreshSet[0]).toContain('SameSite=Lax');
  });

  it('rotates refresh tokens linearly within the same family while preserving authenticatedAt', async () => {
    await createVerifiedUser('rotate@example.com');
    const session1 = await signInUser('rotate@example.com');
    const decoded1 = jwtService.decode(session1.accessToken) as { authTime: number };
    const row1Before = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(session1.refreshToken) },
    });
    expect(row1Before).not.toBeNull();

    const refreshRes1 = await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', testIp)
      .set('Origin', 'http://localhost:5173')
      .set('X-Fincheck-CSRF', '1')
      .set('Cookie', `fincheck_refresh_token=${session1.refreshToken}`)
      .expect(200);

    const at2 = refreshRes1.body.accessToken as string;
    const decoded2 = jwtService.decode(at2) as { authTime: number };
    expect(decoded2.authTime).toBe(decoded1.authTime);

    const t2Cookie = findCookieHeader(refreshRes1, 'fincheck_refresh_token');
    expect(t2Cookie).toBeDefined();
    const t2 = extractCookieValue(t2Cookie!);
    expect(t2).not.toBe(session1.refreshToken);

    const row1After = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(session1.refreshToken) },
    });
    const row2 = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(t2) },
    });
    expect(row1After!.revokedAt).not.toBeNull();
    expect(row1After!.replacedById).toBe(row2!.id);
    expect(row2!.familyId).toBe(row1Before!.familyId);
    expect(row2!.authenticatedAt.getTime()).toBe(row1Before!.authenticatedAt.getTime());
    expect(row2!.revokedAt).toBeNull();

    await request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${at2}`)
      .expect(200);

    // Chain T2 -> T3
    const refreshRes2 = await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', testIp)
      .set('Origin', 'http://localhost:5173')
      .set('X-Fincheck-CSRF', '1')
      .set('Cookie', `fincheck_refresh_token=${t2}`)
      .expect(200);
    const t3 = extractCookieValue(findCookieHeader(refreshRes2, 'fincheck_refresh_token')!);
    expect(t3).not.toBe(t2);
  });

  it('revokes entire family and bumps tokenVersion on rotated token reuse while keeping other families recoverable', async () => {
    const capturedLogs: string[] = [];
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation((msg: unknown) => {
      capturedLogs.push(String(msg));
    });

    try {
      const user = await createVerifiedUser('reuse@example.com');
      const deviceA = await signInUser('reuse@example.com', 'Password@123', '198.51.112.1');
      const deviceB = await signInUser('reuse@example.com', 'Password@123', '198.51.112.2');

      const rowA1 = await prisma.refreshToken.findUnique({
        where: { tokenHash: hashRefreshToken(deviceA.refreshToken) },
      });

      // Device A rotates T1_A -> T2_A
      const rotateA = await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('X-Forwarded-For', '198.51.112.1')
        .set('X-Fincheck-CSRF', '1')
        .set('Cookie', `fincheck_refresh_token=${deviceA.refreshToken}`)
        .expect(200);
      const at2A = rotateA.body.accessToken as string;
      const t2A = extractCookieValue(findCookieHeader(rotateA, 'fincheck_refresh_token')!);

      // Replay stale T1_A
      const replay1 = await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('X-Forwarded-For', '198.51.112.3')
        .set('X-Fincheck-CSRF', '1')
        .set('Cookie', `fincheck_refresh_token=${deviceA.refreshToken}`)
        .expect(401);
      expect(findCookieHeader(replay1, 'fincheck_refresh_token')).toContain('Max-Age=0');

      // All rows in Family A revoked, tokenVersion incremented by 1
      const familyARows = await prisma.refreshToken.findMany({
        where: { familyId: rowA1!.familyId },
      });
      expect(familyARows).toHaveLength(2);
      expect(familyARows.every(r => r.revokedAt !== null)).toBe(true);

      const userAfterReplay1 = await prisma.user.findUnique({ where: { id: user.id } });
      expect(userAfterReplay1!.tokenVersion).toBe(1);

      // Attacker's AT2_A immediately fails GET /users/me with 401
      await request(app.getHttpServer())
        .get('/users/me')
        .set('Authorization', `Bearer ${at2A}`)
        .expect(401);

      // T2_A fails refresh with 401
      await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('X-Forwarded-For', '198.51.112.4')
        .set('X-Fincheck-CSRF', '1')
        .set('Cookie', `fincheck_refresh_token=${t2A}`)
        .expect(401);

      // Replaying T1_A a second time returns 401 without bumping tokenVersion again
      await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('X-Forwarded-For', '198.51.112.5')
        .set('X-Fincheck-CSRF', '1')
        .set('Cookie', `fincheck_refresh_token=${deviceA.refreshToken}`)
        .expect(401);
      const userAfterReplay2 = await prisma.user.findUnique({ where: { id: user.id } });
      expect(userAfterReplay2!.tokenVersion).toBe(1);

      // Device B's old AT_B fails 401 due to tokenVersion bump, then recovers via T1_B
      await request(app.getHttpServer())
        .get('/users/me')
        .set('Authorization', `Bearer ${deviceB.accessToken}`)
        .expect(401);

      const recoverB = await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('X-Forwarded-For', '198.51.112.2')
        .set('X-Fincheck-CSRF', '1')
        .set('Cookie', `fincheck_refresh_token=${deviceB.refreshToken}`)
        .expect(200);
      await request(app.getHttpServer())
        .get('/users/me')
        .set('Authorization', `Bearer ${recoverB.body.accessToken}`)
        .expect(200);

      // Verify structured reuse log and zero secret leakage
      const reuseLog = capturedLogs.find(line => line.includes('refresh_token_reuse_detected'));
      expect(reuseLog).toBeDefined();
      const parsed = JSON.parse(reuseLog!);
      expect(parsed).toMatchObject({
        event: 'refresh_token_reuse_detected',
        userId: user.id,
        familyId: rowA1!.familyId,
        revokedCount: 1,
        tokenVersionBumped: true,
      });
      const allLogs = capturedLogs.join('\n');
      expect(allLogs).not.toContain(deviceA.refreshToken);
      expect(allLogs).not.toContain(hashRefreshToken(deviceA.refreshToken));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('serializes concurrent refreshes with FOR UPDATE and revokes family on duplicate replay', async () => {
    const user = await createVerifiedUser('race@example.com');
    const session = await signInUser('race@example.com');
    const initialRow = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(session.refreshToken) },
    });

    const [res1, res2] = await Promise.all([
      request(app.getHttpServer())
        .post('/auth/refresh')
        .set('X-Forwarded-For', '198.51.113.1')
        .set('X-Fincheck-CSRF', '1')
        .set('Cookie', `fincheck_refresh_token=${session.refreshToken}`),
      request(app.getHttpServer())
        .post('/auth/refresh')
        .set('X-Forwarded-For', '198.51.113.2')
        .set('X-Fincheck-CSRF', '1')
        .set('Cookie', `fincheck_refresh_token=${session.refreshToken}`),
    ]);

    const statuses = [res1.status, res2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 401]);

    const failed = res1.status === 401 ? res1 : res2;
    expect(findCookieHeader(failed, 'fincheck_refresh_token')).toContain('Max-Age=0');

    const activeCount = await prisma.refreshToken.count({
      where: { familyId: initialRow!.familyId, revokedAt: null },
    });
    expect(activeCount).toBe(0);

    const updatedUser = await prisma.user.findUnique({ where: { id: user.id } });
    expect(updatedUser!.tokenVersion).toBe(1);
  });

  it('enforces sliding/absolute expiry, purges expired accounts, and allows refresh during 30-day grace period', async () => {
    // Missing cookie -> 401 + clear cookie
    const missingRes = await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', '198.51.114.1')
      .set('X-Fincheck-CSRF', '1')
      .expect(401);
    expect(findCookieHeader(missingRes, 'fincheck_refresh_token')).toContain('Max-Age=0');

    // Unknown cookie -> 401 + clear cookie
    const unknownRes = await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', '198.51.114.2')
      .set('X-Fincheck-CSRF', '1')
      .set('Cookie', `fincheck_refresh_token=${crypto.randomBytes(32).toString('base64url')}`)
      .expect(401);
    expect(findCookieHeader(unknownRes, 'fincheck_refresh_token')).toContain('Max-Age=0');

    // Expired sliding expiresAt -> 401 + clear cookie + marked revokedAt
    const user1 = await createVerifiedUser('expired-sliding@example.com');
    const session1 = await signInUser('expired-sliding@example.com', 'Password@123', '198.51.114.3');
    const hash1 = hashRefreshToken(session1.refreshToken);
    await prisma.refreshToken.update({
      where: { tokenHash: hash1 },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expiredRes = await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', '198.51.114.3')
      .set('X-Fincheck-CSRF', '1')
      .set('Cookie', `fincheck_refresh_token=${session1.refreshToken}`)
      .expect(401);
    expect(findCookieHeader(expiredRes, 'fincheck_refresh_token')).toContain('Max-Age=0');
    const row1 = await prisma.refreshToken.findUnique({ where: { tokenHash: hash1 } });
    expect(row1!.revokedAt).not.toBeNull();

    // Past 30-day absolute ceiling -> 401 + clear cookie
    const session2 = await signInUser('expired-sliding@example.com', 'Password@123', '198.51.114.4');
    const hash2 = hashRefreshToken(session2.refreshToken);
    await prisma.refreshToken.update({
      where: { tokenHash: hash2 },
      data: { authenticatedAt: new Date(Date.now() - 31 * 86_400_000) },
    });
    const ceilingRes = await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', '198.51.114.4')
      .set('X-Fincheck-CSRF', '1')
      .set('Cookie', `fincheck_refresh_token=${session2.refreshToken}`)
      .expect(401);
    expect(findCookieHeader(ceilingRes, 'fincheck_refresh_token')).toContain('Max-Age=0');

    // Inside 30-day deletion grace period -> refresh succeeds (200), GET /users/me 200, POST /bank-accounts 403
    const graceSession = await signInUser('expired-sliding@example.com', 'Password@123', '198.51.114.5');
    await prisma.user.update({
      where: { id: user1.id },
      data: {
        deletedAt: new Date(Date.now() - 86_400_000),
        scheduledPurgeAt: new Date(Date.now() + 29 * 86_400_000),
      },
    });
    const graceRefresh = await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', '198.51.114.5')
      .set('X-Fincheck-CSRF', '1')
      .set('Cookie', `fincheck_refresh_token=${graceSession.refreshToken}`)
      .expect(200);
    const graceAt = graceRefresh.body.accessToken as string;
    const graceT2 = extractCookieValue(findCookieHeader(graceRefresh, 'fincheck_refresh_token')!);
    await request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${graceAt}`)
      .expect(200);
    const writeBlocked = await request(app.getHttpServer())
      .post('/bank-accounts')
      .set('Authorization', `Bearer ${graceAt}`)
      .send({ name: 'Test', initialBalance: 0, type: 'CHECKING', color: '#000000' })
      .expect(403);
    expect(writeBlocked.body.code).toBe('ACCOUNT_PENDING_DELETION');

    // Scheduled purge expired -> refresh fails 401, revokes family, clears cookie
    await prisma.user.update({
      where: { id: user1.id },
      data: { scheduledPurgeAt: new Date(Date.now() - 1000) },
    });
    const purgedRes = await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', '198.51.114.6')
      .set('X-Fincheck-CSRF', '1')
      .set('Cookie', `fincheck_refresh_token=${graceT2}`)
      .expect(401);
    expect(findCookieHeader(purgedRes, 'fincheck_refresh_token')).toContain('Max-Age=0');
    const purgedRow = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(graceT2) },
    });
    expect(purgedRow!.revokedAt).not.toBeNull();
  });

  it('rejects missing CSRF header or disallowed Origin with 403 before touching tokens', async () => {
    await createVerifiedUser('csrf@example.com');
    const session = await signInUser('csrf@example.com', 'Password@123', '198.51.115.1');
    const tokenHash = hashRefreshToken(session.refreshToken);

    // Missing header on /auth/refresh
    const missingHeader = await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', '198.51.115.2')
      .set('Cookie', `fincheck_refresh_token=${session.refreshToken}`)
      .expect(403);
    expect(missingHeader.body.code).toBe('CSRF_CHECK_FAILED');

    // Wrong header value on /auth/refresh
    const wrongHeader = await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', '198.51.115.3')
      .set('X-Fincheck-CSRF', '0')
      .set('Cookie', `fincheck_refresh_token=${session.refreshToken}`)
      .expect(403);
    expect(wrongHeader.body.code).toBe('CSRF_CHECK_FAILED');

    // Disallowed Origin on /auth/refresh
    const badOriginRefresh = await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', '198.51.115.4')
      .set('X-Fincheck-CSRF', '1')
      .set('Origin', 'https://evil.example')
      .set('Cookie', `fincheck_refresh_token=${session.refreshToken}`)
      .expect(403);
    expect(badOriginRefresh.body.code).toBe('CSRF_CHECK_FAILED');

    // Disallowed Origin on /auth/signout
    const badOriginSignout = await request(app.getHttpServer())
      .post('/auth/signout')
      .set('X-Forwarded-For', '198.51.115.5')
      .set('X-Fincheck-CSRF', '1')
      .set('Origin', 'https://evil.example')
      .set('Cookie', `fincheck_refresh_token=${session.refreshToken}`)
      .expect(403);
    expect(badOriginSignout.body.code).toBe('CSRF_CHECK_FAILED');

    // DB confirms token is still untouched
    const row = await prisma.refreshToken.findUnique({ where: { tokenHash } });
    expect(row!.revokedAt).toBeNull();
    expect(row!.replacedById).toBeNull();

    // Valid CSRF + allowed Origin succeeds
    const validRes = await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', '198.51.115.6')
      .set('X-Fincheck-CSRF', '1')
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `fincheck_refresh_token=${session.refreshToken}`)
      .expect(200);
    expect(typeof validRes.body.accessToken).toBe('string');

    // Rate limit on /auth/refresh (30/60s -> 31st call returns 429)
    const throttleIp = '198.51.115.99';
    for (let i = 0; i < 30; i += 1) {
      await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('X-Forwarded-For', throttleIp)
        .set('X-Fincheck-CSRF', '1')
        .expect(401);
    }
    await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', throttleIp)
      .set('X-Fincheck-CSRF', '1')
      .expect(429);
  });

  it('revokes only the current family on signout and remains idempotent without an access token', async () => {
    const user = await createVerifiedUser('signout@example.com');
    const deviceA = await signInUser('signout@example.com', 'Password@123', '198.51.116.1');
    const deviceB = await signInUser('signout@example.com', 'Password@123', '198.51.116.2');

    // Device A signs out with no Authorization header
    const signoutRes = await request(app.getHttpServer())
      .post('/auth/signout')
      .set('X-Forwarded-For', '198.51.116.1')
      .set('X-Fincheck-CSRF', '1')
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `fincheck_refresh_token=${deviceA.refreshToken}`)
      .expect(204);
    expect(findCookieHeader(signoutRes, 'fincheck_refresh_token')).toContain('Max-Age=0');

    // Family A revoked, tokenVersion unchanged
    const rowA = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(deviceA.refreshToken) },
    });
    expect(rowA!.revokedAt).not.toBeNull();
    const userAfter = await prisma.user.findUnique({ where: { id: user.id } });
    expect(userAfter!.tokenVersion).toBe(0);

    // Replaying T1_A returns 401 and does NOT bump tokenVersion
    await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', '198.51.116.1')
      .set('X-Fincheck-CSRF', '1')
      .set('Cookie', `fincheck_refresh_token=${deviceA.refreshToken}`)
      .expect(401);
    const userAfterReplay = await prisma.user.findUnique({ where: { id: user.id } });
    expect(userAfterReplay!.tokenVersion).toBe(0);

    // Device B still rotates cleanly
    await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', '198.51.116.2')
      .set('X-Fincheck-CSRF', '1')
      .set('Cookie', `fincheck_refresh_token=${deviceB.refreshToken}`)
      .expect(200);

    // Calling signout again with no cookie is idempotent 204 + clear cookie
    const idempotentRes = await request(app.getHttpServer())
      .post('/auth/signout')
      .set('X-Forwarded-For', '198.51.116.3')
      .set('X-Fincheck-CSRF', '1')
      .expect(204);
    expect(findCookieHeader(idempotentRes, 'fincheck_refresh_token')).toContain('Max-Age=0');
  });
});
