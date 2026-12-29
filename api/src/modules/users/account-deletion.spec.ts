import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { hash } from 'bcryptjs';
import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExpenseIntentExtractor } from 'src/modules/transaction-chat/expense-intent';
import { PrismaService } from 'src/shared/database/prisma.service';
import { PasswordResetMailer, PasswordResetMessage } from '../auth/password-reset.mailer';
import { UsersService } from './users.service';

describe('Account deletion and data export', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let usersService: UsersService;
  let originalEnv: NodeJS.ProcessEnv;
  let testCaseIndex = 0;
  let testIp = '198.51.100.1';
  const sentMessages: PasswordResetMessage[] = [];
  const sendResetCode = vi.fn<PasswordResetMailer['sendResetCode']>();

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
    };

    const { AppModule } = await import('src/app.module');
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ExpenseIntentExtractor)
      .useValue({ async extract() { throw new Error('Disabled'); } })
      .overrideProvider(PasswordResetMailer)
      .useValue({ sendResetCode })
      .compile();

    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    usersService = app.get(UsersService);
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    process.env = originalEnv;
  });

  beforeEach(async () => {
    testCaseIndex += 1;
    testIp = `192.0.2.${testCaseIndex}`;
    sentMessages.length = 0;
    sendResetCode.mockReset();
    sendResetCode.mockImplementation(async msg => {
      sentMessages.push(msg);
    });
    await prisma.accountDeletionCode.deleteMany();
    await prisma.emailOtpCode.deleteMany();
  });

  async function createAuthenticatedUser(password = 'DeletePass@123') {
    const email = `delete-${randomUUID()}@fincheck.local`;
    const user = await prisma.user.create({
      data: {
        name: 'Delete User',
        email,
        password: await hash(password, 12),
        emailVerifiedAt: new Date(),
      },
    });
    const loginRes = await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email, password })
      .expect(200);
    return {
      user,
      email,
      password,
      token: loginRes.body.accessToken as string,
    };
  }

  it("exports only the caller's financial data without password hashes", async () => {
    await request(app.getHttpServer()).get('/users/me/export').expect(401);

    const caller = await createAuthenticatedUser();
    const other = await createAuthenticatedUser();

    const callerAccount = await prisma.bankAccount.create({
      data: { userId: caller.user.id, name: 'Caller Checking', initialBalance: 500, type: 'CHECKING', color: '#12B886' },
    });
    const callerCategory = await prisma.category.create({
      data: { userId: caller.user.id, name: 'Food', icon: 'food', type: 'OUTCOME' },
    });
    await prisma.transaction.create({
      data: {
        userId: caller.user.id,
        bankAccountId: callerAccount.id,
        categoryId: callerCategory.id,
        name: 'Lunch',
        value: 45.9,
        type: 'OUTCOME',
      },
    });

    await prisma.bankAccount.create({
      data: { userId: other.user.id, name: 'Other Secret Account', initialBalance: 9999, type: 'CASH', color: '#FAB005' },
    });

    const exportRes = await request(app.getHttpServer())
      .get('/users/me/export')
      .set('Authorization', `Bearer ${caller.token}`)
      .expect(200);

    expect(exportRes.body.user).toEqual({
      id: caller.user.id,
      name: 'Delete User',
      email: caller.email,
      role: 'USER',
    });
    expect(exportRes.body.user).not.toHaveProperty('password');
    expect(exportRes.body.bankAccounts).toHaveLength(1);
    expect(exportRes.body.bankAccounts[0].name).toBe('Caller Checking');
    expect(exportRes.body.categories).toHaveLength(1);
    expect(exportRes.body.transactions).toHaveLength(1);
    expect(exportRes.body.transactions[0].name).toBe('Lunch');
    expect(typeof exportRes.body.exportedAt).toBe('string');
  });

  it('issues hashed 6-digit deletion codes and handles rate limits and mailer errors', async () => {
    await request(app.getHttpServer()).post('/users/me/delete/request').expect(401);

    const { user, token } = await createAuthenticatedUser();
    await request(app.getHttpServer())
      .post('/users/me/delete/request')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Forwarded-For', testIp)
      .expect(200);

    expect(sentMessages[0].code).toMatch(/^\d{6}$/);
    expect(sentMessages[0].purpose).toBe('delete');

    const firstRow = await prisma.accountDeletionCode.findFirstOrThrow({ where: { userId: user.id } });
    const expectedHash = createHash('sha256').update(`${user.id}:${sentMessages[0].code}`).digest('hex');
    expect(firstRow.codeHash).toBe(expectedHash);

    await request(app.getHttpServer())
      .post('/users/me/delete/request')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Forwarded-For', testIp)
      .expect(200);
    const superseded = await prisma.accountDeletionCode.findUniqueOrThrow({ where: { id: firstRow.id } });
    expect(superseded.consumedAt).not.toBeNull();

    sendResetCode.mockRejectedValueOnce(new Error('SMTP offline'));
    await request(app.getHttpServer())
      .post('/users/me/delete/request')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Forwarded-For', testIp)
      .expect(503);

    for (let i = 0; i < 2; i += 1) {
      await request(app.getHttpServer())
        .post('/users/me/delete/request')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Forwarded-For', testIp)
        .expect(200);
    }
    await request(app.getHttpServer())
      .post('/users/me/delete/request')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Forwarded-For', testIp)
      .expect(429);
  });

  it('schedules deletion for 30 days and revokes active sessions', async () => {
    const { user, token } = await createAuthenticatedUser();
    await request(app.getHttpServer())
      .post('/users/me/delete/request')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Forwarded-For', testIp)
      .expect(200);
    const code = sentMessages[0].code;

    const confirmRes = await request(app.getHttpServer())
      .post('/users/me/delete/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ code, confirmation: 'DELETE' })
      .expect(200);

    const updated = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { deletedAt: true, scheduledPurgeAt: true, tokenVersion: true },
    });
    expect(updated.deletedAt).toBeInstanceOf(Date);
    expect(updated.scheduledPurgeAt).toBeInstanceOf(Date);
    expect(updated.tokenVersion).toBe(1);

    const graceMs = updated.scheduledPurgeAt!.getTime() - updated.deletedAt!.getTime();
    expect(graceMs).toBeGreaterThanOrEqual(29 * 24 * 60 * 60 * 1000);
    expect(confirmRes.body.scheduledPurgeAt).toBe(updated.scheduledPurgeAt!.toISOString());

    await request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(401);
  });

  it('rejects invalid confirmation, 5th wrong attempt, expired, and replayed deletion codes', async () => {
    const { user, token } = await createAuthenticatedUser();
    await request(app.getHttpServer())
      .post('/users/me/delete/request')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Forwarded-For', testIp)
      .expect(200);
    const validCode = sentMessages[0].code;
    const wrongCode = validCode === '000000' ? '111111' : '000000';

    await request(app.getHttpServer())
      .post('/users/me/delete/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: validCode, confirmation: 'NOPE' })
      .expect(400);

    for (let i = 0; i < 5; i += 1) {
      await request(app.getHttpServer())
        .post('/users/me/delete/confirm')
        .set('Authorization', `Bearer ${token}`)
        .send({ code: wrongCode, confirmation: 'DELETE' })
        .expect(400);
    }

    await request(app.getHttpServer())
      .post('/users/me/delete/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: validCode, confirmation: 'DELETE' })
      .expect(400);

    await request(app.getHttpServer())
      .post('/users/me/delete/request')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Forwarded-For', testIp)
      .expect(200);
    const expiredCode = sentMessages[1].code;
    const latest = await prisma.accountDeletionCode.findFirstOrThrow({
      where: { userId: user.id, consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    await prisma.accountDeletionCode.update({
      where: { id: latest.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await request(app.getHttpServer())
      .post('/users/me/delete/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: expiredCode, confirmation: 'DELETE' })
      .expect(400);

    await request(app.getHttpServer())
      .post('/users/me/delete/request')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Forwarded-For', testIp)
      .expect(200);
    const finalCode = sentMessages[2].code;
    await request(app.getHttpServer())
      .post('/users/me/delete/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: finalCode, confirmation: 'DELETE' })
      .expect(200);

    await request(app.getHttpServer())
      .post('/users/me/delete/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: finalCode, confirmation: 'DELETE' })
      .expect(401);
  });

  it('blocks normal signin during grace period and reactivates via email OTP', async () => {
    const { user, email, password, token } = await createAuthenticatedUser();
    await request(app.getHttpServer())
      .post('/users/me/delete/request')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Forwarded-For', testIp)
      .expect(200);
    await request(app.getHttpServer())
      .post('/users/me/delete/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: sentMessages[0].code, confirmation: 'DELETE' })
      .expect(200);

    const readOnlySigninRes = await request(app.getHttpServer())
      .post('/auth/signin')
      .send({ email, password })
      .expect(200);
    const readOnlyToken = readOnlySigninRes.body.accessToken as string;

    const mePending = await request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${readOnlyToken}`)
      .expect(200);
    expect(mePending.body.deletedAt).toBeTruthy();

    await request(app.getHttpServer())
      .get('/users/me/export')
      .set('Authorization', `Bearer ${readOnlyToken}`)
      .expect(200);

    const writeBlockedRes = await request(app.getHttpServer())
      .post('/bank-accounts')
      .set('Authorization', `Bearer ${readOnlyToken}`)
      .send({ name: 'Blocked', initialBalance: 0, color: '#000', type: 'CHECKING' })
      .expect(403);
    expect(writeBlockedRes.body.code).toBe('ACCOUNT_PENDING_DELETION');

    await request(app.getHttpServer())
      .post('/auth/otp/request')
      .set('X-Forwarded-For', testIp)
      .send({ email })
      .expect(200);
    const otpCode = sentMessages[1].code;

    await request(app.getHttpServer())
      .post('/auth/reactivate')
      .set('X-Forwarded-For', testIp)
      .send({ email, code: otpCode === '000000' ? '111111' : '000000' })
      .expect(400);

    const reactivateRes = await request(app.getHttpServer())
      .post('/auth/reactivate')
      .set('X-Forwarded-For', testIp)
      .send({ email, code: otpCode })
      .expect(200);
    expect(typeof reactivateRes.body.accessToken).toBe('string');

    const restored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(restored.deletedAt).toBeNull();
    expect(restored.scheduledPurgeAt).toBeNull();

    await request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${reactivateRes.body.accessToken as string}`)
      .expect(200);
  });

  it('purges only accounts past their scheduled deletion deadline', async () => {
    const expired = await createAuthenticatedUser();
    const unexpired = await createAuthenticatedUser();
    const now = new Date();

    await prisma.bankAccount.create({
      data: { userId: expired.user.id, name: 'Expired Account', initialBalance: 10, type: 'CASH', color: '#12B886' },
    });
    await prisma.user.update({
      where: { id: expired.user.id },
      data: {
        deletedAt: new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000),
        scheduledPurgeAt: new Date(now.getTime() - 1000),
      },
    });
    await prisma.user.update({
      where: { id: unexpired.user.id },
      data: {
        deletedAt: now,
        scheduledPurgeAt: new Date(now.getTime() + 29 * 24 * 60 * 60 * 1000),
      },
    });

    const result = await usersService.purgeExpiredDeletedAccounts(now);
    expect(result.purgedCount).toBe(1);

    expect(await prisma.user.findUnique({ where: { id: expired.user.id } })).toBeNull();
    expect(await prisma.bankAccount.count({ where: { userId: expired.user.id } })).toBe(0);
    expect(await prisma.user.findUnique({ where: { id: unexpired.user.id } })).not.toBeNull();
  });
});
