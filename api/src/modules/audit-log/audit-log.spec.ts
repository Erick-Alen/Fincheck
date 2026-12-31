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
import { hashAuditIp } from './audit-log.sanitizer';
import { AuditLogService } from './audit-log.service';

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

describe('Append-only Audit Log (PR 1.3)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let auditLog: AuditLogService;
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
      JWT_SECRET: 'fincheck-audit-test-secret',
      AUDIT_LOG_HMAC_SECRET: 'fincheck-audit-hmac-secret',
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
    auditLog = app.get(AuditLogService);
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
    await prisma.transaction.deleteMany();
    await prisma.bankAccount.deleteMany();
    await prisma.category.deleteMany();
    await prisma.user.deleteMany();
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "audit_logs"');
  });

  afterAll(async () => {
    await app.close();
    process.env = originalEnv;
  });

  it('enforces append-only immutability at the PostgreSQL layer while surviving user purge', async () => {
    const serviceProto = Object.getOwnPropertyNames(Object.getPrototypeOf(auditLog));
    expect(serviceProto).toContain('record');
    expect(serviceProto).toContain('listForUser');
    expect(serviceProto.some(name => /update|delete|remove|purge|clear/i.test(name))).toBe(false);

    const user = await prisma.user.create({
      data: {
        name: 'Audit Victim',
        email: 'audit-immutable@example.com',
        password: await hash('StrongPass123!', 4),
        emailVerifiedAt: new Date(),
      },
    });

    await auditLog.record({
      userId: user.id,
      action: 'AUTH_SIGNIN_SUCCESS',
      outcome: 'SUCCESS',
      resourceType: 'session',
      clientIp: '198.51.100.10',
      userAgent: 'Vitest/1.0',
      metadata: { via: 'signin' },
    });

    const entry = await prisma.auditLog.findFirstOrThrow({ where: { userId: user.id } });

    await expect(
      prisma.$executeRaw`UPDATE audit_logs SET action = 'TAMPERED' WHERE id = ${entry.id}::uuid`,
    ).rejects.toThrow(/append-only/i);

    await expect(
      prisma.$executeRaw`UPDATE audit_logs SET user_id = NULL WHERE id = ${entry.id}::uuid`,
    ).rejects.toThrow(/append-only/i);

    await expect(
      prisma.$executeRaw`DELETE FROM audit_logs WHERE id = ${entry.id}::uuid`,
    ).rejects.toThrow(/append-only/i);

    // Purging the user triggers PostgreSQL's internal ON DELETE SET NULL cascade and preserves the row.
    await prisma.user.delete({ where: { id: user.id } });

    const survived = await prisma.auditLog.findUniqueOrThrow({ where: { id: entry.id } });
    expect(survived.userId).toBeNull();
    expect(survived.action).toBe('AUTH_SIGNIN_SUCCESS');
    expect(survived.outcome).toBe('SUCCESS');
    expect(survived.ipHash).toBe(entry.ipHash);
  });

  it('never persists raw PII, secrets, tokens, codes, or raw IPs in audit_logs', async () => {
    const rawIp = '203.0.113.42';
    const rawIpv6 = '2001:db8:85a3::8a2e:370:7334';
    const rawEmail = 'secret-user@example.com';
    const rawPassword = 'SuperSecretPassword!99';
    const rawOpaqueToken = 'opaque_refresh_secret_token_9876543210abcdef';
    const rawOtp = '654321';
    const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sigpart12345';

    await auditLog.record({
      userId: null,
      action: 'AUTH_SIGNIN_FAILED',
      outcome: 'FAILURE',
      resourceType: 'auth',
      resourceId: `user-${rawEmail}`,
      clientIp: rawIp,
      userAgent: `Mozilla/5.0 (${rawEmail}; ${rawIp}; ${rawIpv6}; Bearer ${rawOpaqueToken}; otp=${rawOtp}; password=${rawPassword}; ${fakeJwt}) ${'x'.repeat(200)}`,
      metadata: {
        reason: `denied for ${rawEmail} from ${rawIpv6} with ${rawOpaqueToken} otp=${rawOtp} password=${rawPassword} ${fakeJwt}`,
        email: rawEmail,
        password: rawPassword,
        token: 'raw-refresh-token-secret',
        accessToken: fakeJwt,
        code: '123456',
        otp: rawOtp,
        cookie: 'fincheck_refresh_token=abc',
        ip: rawIp,
        name: 'Private Name',
      },
    });

    const directRow = await prisma.auditLog.findFirstOrThrow();
    const serialized = JSON.stringify(directRow);
    expect(serialized).not.toContain(rawIp);
    expect(serialized).not.toContain(rawIpv6);
    expect(serialized).not.toContain(rawEmail);
    expect(serialized).not.toContain(rawPassword);
    expect(serialized).not.toContain(rawOpaqueToken);
    expect(serialized).not.toContain(rawOtp);
    expect(serialized).not.toContain(fakeJwt);
    expect(directRow.ipHash).toBe(hashAuditIp(rawIp, process.env));
    expect(directRow.ipHash).toMatch(/^[a-f0-9]{64}$/);
    expect(directRow.userAgent).not.toBeNull();
    expect(directRow.userAgent!.length).toBeLessThanOrEqual(128);

    const directSerialized = JSON.stringify(directRow);
    expect(directSerialized).not.toContain(rawIp);
    expect(directSerialized).not.toContain(rawEmail);
    expect(directSerialized).not.toContain(rawPassword);
    expect(directSerialized).not.toContain(fakeJwt);
    expect(directSerialized).not.toContain('raw-refresh-token-secret');
    expect(directSerialized).not.toContain('123456');
    expect(directSerialized).not.toContain('654321');
    expect(directSerialized).not.toContain('Private Name');
    expect(directRow.metadata).toEqual({
      reason: 'denied for [REDACTED] from [REDACTED] with [REDACTED] [REDACTED] [REDACTED] [REDACTED]',
    });

    // Full HTTP signup -> verify -> signin -> refresh -> password change -> deletion request
    const flowIp = '198.51.100.77';
    const flowEmail = 'no-pii-flow@example.com';
    const flowPassword = 'InitialPassword!123';
    const nextPassword = 'RotatedPassword!456';

    await request(app.getHttpServer())
      .post('/auth/signup')
      .set('X-Forwarded-For', flowIp)
      .send({ name: 'No PII User', email: flowEmail, password: flowPassword })
      .expect(201);

    const verifyCode = sentMessages.at(-1)!.code;
    const verifyRes = await request(app.getHttpServer())
      .post('/auth/verify-email')
      .set('X-Forwarded-For', flowIp)
      .send({ email: flowEmail, code: verifyCode, password: flowPassword })
      .expect(200);

    const refreshToken = extractCookieValue(findCookieHeader(verifyRes, 'fincheck_refresh_token')!);
    const refreshRes = await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', flowIp)
      .set('X-Fincheck-CSRF', '1')
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `fincheck_refresh_token=${refreshToken}`)
      .expect(200);

    const rotatedRefresh = extractCookieValue(findCookieHeader(refreshRes, 'fincheck_refresh_token')!);
    const accessToken = refreshRes.body.accessToken as string;

    const pwRes = await request(app.getHttpServer())
      .post('/users/me/password')
      .set('X-Forwarded-For', flowIp)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ currentPassword: flowPassword, password: nextPassword })
      .expect(200);

    const freshAccessToken = pwRes.body.accessToken as string;
    await request(app.getHttpServer())
      .post('/users/me/delete/request')
      .set('X-Forwarded-For', flowIp)
      .set('Authorization', `Bearer ${freshAccessToken}`)
      .expect(200);

    const deletionCode = sentMessages.at(-1)!.code;
    const allRows = await prisma.auditLog.findMany();
    const allSerialized = JSON.stringify(allRows);

    for (const secret of [
      flowIp,
      flowEmail,
      flowPassword,
      nextPassword,
      verifyCode,
      deletionCode,
      refreshToken,
      rotatedRefresh,
      accessToken,
      freshAccessToken,
    ]) {
      expect(allSerialized).not.toContain(secret);
    }
  });

  it('records auth, session, OAuth, user lifecycle, and financial mutation events', async () => {
    const email = 'full-audit@example.com';
    const password = 'StrongPassword!1';
    const nextPassword = 'StrongPassword!2';
    const ip = '198.51.100.88';

    await request(app.getHttpServer())
      .post('/auth/signup')
      .set('X-Forwarded-For', ip)
      .send({ name: 'Full Audit', email, password })
      .expect(201);

    // Unverified signin attempt -> AUTH_SIGNIN_FAILED
    await request(app.getHttpServer())
      .post('/auth/signin')
      .set('X-Forwarded-For', ip)
      .send({ email, password })
      .expect(403);

    const verifyCode = sentMessages.at(-1)!.code;
    await request(app.getHttpServer())
      .post('/auth/verify-email')
      .set('X-Forwarded-For', ip)
      .send({ email, code: verifyCode, password })
      .expect(200);

    // Wrong password -> AUTH_SIGNIN_FAILED
    await request(app.getHttpServer())
      .post('/auth/signin')
      .set('X-Forwarded-For', ip)
      .send({ email, password: 'WrongPassword!1' })
      .expect(401);

    // Valid signin -> AUTH_SIGNIN_SUCCESS
    const signinRes = await request(app.getHttpServer())
      .post('/auth/signin')
      .set('X-Forwarded-For', ip)
      .send({ email, password })
      .expect(200);

    const rt1 = extractCookieValue(findCookieHeader(signinRes, 'fincheck_refresh_token')!);

    // Missing CSRF -> AUTH_CSRF_REJECTED
    await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', ip)
      .set('Cookie', `fincheck_refresh_token=${rt1}`)
      .expect(403);

    // Valid refresh -> AUTH_REFRESH_ROTATED
    const refreshRes = await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', ip)
      .set('X-Fincheck-CSRF', '1')
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `fincheck_refresh_token=${rt1}`)
      .expect(200);
    expect(refreshRes.body.accessToken).toBeTruthy();

    // Replay rt1 -> AUTH_REFRESH_REUSE_DETECTED
    await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('X-Forwarded-For', ip)
      .set('X-Fincheck-CSRF', '1')
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `fincheck_refresh_token=${rt1}`)
      .expect(401);

    // Fresh signin for authenticated operations
    const signin2 = await request(app.getHttpServer())
      .post('/auth/signin')
      .set('X-Forwarded-For', ip)
      .send({ email, password })
      .expect(200);
    let accessToken = signin2.body.accessToken as string;

    // Link & unlink Google OAuth
    const linkStart = await request(app.getHttpServer())
      .get('/auth/oauth/google/link/start')
      .set('Authorization', `Bearer ${accessToken}`)
      .query({ redirectUri: 'http://localhost:5173/oauth/callback/google/link' })
      .expect(200);
    const linkNonceCookie = findCookieHeader(linkStart, 'fincheck_oauth_nonce')!.split(';')[0];
    const linkState = new URL(linkStart.body.authorizationUrl).searchParams.get('state')!;
    googleExchange.mockResolvedValueOnce({
      providerAccountId: 'google-audit-1',
      verifiedEmail: 'other-google@example.com',
      name: 'Google Audit',
    });
    await request(app.getHttpServer())
      .post('/auth/oauth/google/link/callback')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Cookie', linkNonceCookie)
      .send({
        code: 'oauth-code-1',
        state: linkState,
        redirectUri: 'http://localhost:5173/oauth/callback/google/link',
      })
      .expect(200);

    await request(app.getHttpServer())
      .delete('/users/me/connections/google')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);

    // Change password -> USER_PASSWORD_CHANGED
    const pwRes = await request(app.getHttpServer())
      .post('/users/me/password')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ currentPassword: password, password: nextPassword })
      .expect(200);
    accessToken = pwRes.body.accessToken as string;
    const rtAfterPw = extractCookieValue(findCookieHeader(pwRes, 'fincheck_refresh_token')!);

    // Financial mutations: bank account + transaction CRUD
    const accountRes = await request(app.getHttpServer())
      .post('/bank-accounts')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ name: 'Checking', initialBalance: 1000, type: 'CHECKING', color: '#000000' })
      .expect(201);
    const bankAccountId = accountRes.body.id as string;

    await request(app.getHttpServer())
      .put(`/bank-accounts/${bankAccountId}`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ name: 'Checking Updated', initialBalance: 1200, type: 'CHECKING', color: '#111111' })
      .expect(200);

    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    const category = await prisma.category.findFirstOrThrow({ where: { userId: user.id, type: 'OUTCOME' } });

    const txRes = await request(app.getHttpServer())
      .post('/transactions')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        bankAccountId,
        categoryId: category.id,
        name: 'Coffee',
        value: 15.5,
        date: new Date().toISOString(),
        type: 'OUTCOME',
      })
      .expect(201);
    const transactionId = txRes.body.id as string;

    await request(app.getHttpServer())
      .put(`/transactions/${transactionId}`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        bankAccountId,
        categoryId: category.id,
        name: 'Coffee & Cake',
        value: 25,
        date: new Date().toISOString(),
        type: 'OUTCOME',
      })
      .expect(200);

    await request(app.getHttpServer())
      .delete(`/transactions/${transactionId}`)
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(204);

    await request(app.getHttpServer())
      .delete(`/bank-accounts/${bankAccountId}`)
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(204);

    // Data export -> USER_DATA_EXPORTED
    await request(app.getHttpServer())
      .get('/users/me/export')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);

    // Signout -> AUTH_SIGNOUT
    await request(app.getHttpServer())
      .post('/auth/signout')
      .set('X-Fincheck-CSRF', '1')
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `fincheck_refresh_token=${rtAfterPw}`)
      .expect(204);

    // Request & confirm deletion -> USER_DELETION_REQUESTED, USER_DELETION_CONFIRMED
    await request(app.getHttpServer())
      .post('/users/me/delete/request')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    const deleteCode = sentMessages.at(-1)!.code;
    await request(app.getHttpServer())
      .post('/users/me/delete/confirm')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ code: deleteCode, confirmation: 'DELETE' })
      .expect(200);

    const rows = await prisma.auditLog.findMany({ orderBy: { createdAt: 'asc' } });
    const actions = new Set(rows.map(row => row.action));

    for (const expectedAction of [
      'AUTH_SIGNUP',
      'AUTH_SIGNIN_FAILED',
      'AUTH_EMAIL_VERIFIED',
      'AUTH_SIGNIN_SUCCESS',
      'AUTH_CSRF_REJECTED',
      'AUTH_REFRESH_ROTATED',
      'AUTH_REFRESH_REUSE_DETECTED',
      'AUTH_OAUTH_LINKED',
      'AUTH_OAUTH_UNLINKED',
      'USER_PASSWORD_CHANGED',
      'BANK_ACCOUNT_CREATED',
      'BANK_ACCOUNT_UPDATED',
      'BANK_ACCOUNT_DELETED',
      'TRANSACTION_CREATED',
      'TRANSACTION_UPDATED',
      'TRANSACTION_DELETED',
      'USER_DATA_EXPORTED',
      'AUTH_SIGNOUT',
      'USER_DELETION_REQUESTED',
      'USER_DELETION_CONFIRMED',
    ]) {
      expect(actions.has(expectedAction), `Expected audit action ${expectedAction}`).toBe(true);
    }

    // Ensure transaction/bank account free-text names were not stored in audit_logs
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain('Coffee & Cake');
    expect(serialized).not.toContain('Checking Updated');
  });

  it('returns caller-scoped paginated audit logs and works during deletion grace period', async () => {
    const pw = await hash('StrongPass123!', 4);
    const userA = await prisma.user.create({
      data: { name: 'User A', email: 'user-a@example.com', password: pw, emailVerifiedAt: new Date() },
    });
    const userB = await prisma.user.create({
      data: { name: 'User B', email: 'user-b@example.com', password: pw, emailVerifiedAt: new Date() },
    });

    const signinA = await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email: 'user-a@example.com', password: 'StrongPass123!' })
      .expect(200);
    const tokenA = signinA.body.accessToken as string;

    await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email: 'user-b@example.com', password: 'StrongPass123!' })
      .expect(200);

    await auditLog.record({
      userId: userA.id,
      action: 'USER_DATA_EXPORTED',
      outcome: 'SUCCESS',
      resourceType: 'user',
      resourceId: userA.id,
      clientIp: '198.51.100.1',
      metadata: { accountsCount: 1 },
    });
    await auditLog.record({
      userId: userA.id,
      action: 'USER_PASSWORD_CHANGED',
      outcome: 'SUCCESS',
      resourceType: 'user',
      resourceId: userA.id,
      clientIp: '198.51.100.1',
      metadata: { initial: false, sessionsRevokedCount: 1 },
    });
    await auditLog.record({
      userId: userB.id,
      action: 'USER_DELETION_REQUESTED',
      outcome: 'SUCCESS',
      resourceType: 'user',
      resourceId: userB.id,
    });

    const page1 = await request(app.getHttpServer())
      .get('/users/me/audit-logs?page=1&pageSize=2')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);

    expect(page1.body.page).toBe(1);
    expect(page1.body.pageSize).toBe(2);
    expect(page1.body.total).toBe(3);
    expect(page1.body.hasMore).toBe(true);
    expect(page1.body.items).toHaveLength(2);
    for (const item of page1.body.items) {
      expect(item.action).not.toBe('USER_DELETION_REQUESTED');
      expect(item).not.toHaveProperty('ipHash');
      expect(item).not.toHaveProperty('userAgent');
    }

    const page2 = await request(app.getHttpServer())
      .get('/users/me/audit-logs?page=2&pageSize=2')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);

    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.hasMore).toBe(false);
    expect(page2.body.items[0].id).not.toBe(page1.body.items[0].id);

    const filtered = await request(app.getHttpServer())
      .get('/users/me/audit-logs?action=USER_DATA_EXPORTED')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(filtered.body.total).toBe(1);
    expect(filtered.body.items[0].action).toBe('USER_DATA_EXPORTED');

    // Unknown query parameter rejected by strict ValidationPipe
    await request(app.getHttpServer())
      .get('/users/me/audit-logs?unknownParam=1')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(400);

    // Works during 30-day deletion grace period (read-only GET allowed by AuthGuard)
    await prisma.user.update({
      where: { id: userA.id },
      data: {
        deletedAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
        scheduledPurgeAt: new Date(Date.now() + 29 * 24 * 60 * 60 * 1000),
      },
    });

    const graceRes = await request(app.getHttpServer())
      .get('/users/me/audit-logs')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(graceRes.body.total).toBe(3);
  });
});
