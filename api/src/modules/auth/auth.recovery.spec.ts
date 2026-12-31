import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { hash } from 'bcryptjs';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExpenseIntentExtractor } from 'src/modules/transaction-chat/expense-intent';
import { PrismaService } from 'src/shared/database/prisma.service';
import { PasswordResetMailer, PasswordResetMessage } from './password-reset.mailer';

const forgotPath = '/auth/forgot-password';
const resetPath = '/auth/reset-password';
const signinPath = '/auth/signin';

describe('Password recovery routes', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let originalEnv: NodeJS.ProcessEnv;
  let testCaseIndex = 0;
  let testIp = '198.51.100.1';
  const sentMessages: PasswordResetMessage[] = [];
  const sendResetCode = vi.fn<PasswordResetMailer['sendResetCode']>();

  function postForgot(body: Record<string, unknown>, ip = testIp) {
    return request(app.getHttpServer()).post(forgotPath).set('X-Forwarded-For', ip).send(body);
  }

  function postReset(body: Record<string, unknown>, ip = testIp) {
    return request(app.getHttpServer()).post(resetPath).set('X-Forwarded-For', ip).send(body);
  }

  async function bootApp(customEnv: Record<string, string | undefined> = {}, overrideMailer = true) {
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
    let builder = Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ExpenseIntentExtractor)
      .useValue({ async extract() { throw new Error('Disabled'); } });
    if (overrideMailer) {
      builder = builder.overrideProvider(PasswordResetMailer).useValue({ sendResetCode });
    }
    const mod = await builder.compile();
    const instance = mod.createNestApplication();
    instance.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await instance.init();
    return { instance, db: instance.get(PrismaService) };
  }

  beforeAll(async () => {
    originalEnv = process.env;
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
    testIp = `198.51.100.${testCaseIndex}`;
    sentMessages.length = 0;
    sendResetCode.mockReset();
    sendResetCode.mockImplementation(async msg => {
      sentMessages.push(msg);
    });
    await prisma.passwordResetCode.deleteMany();
  });

  async function createTestUser(password = 'OldPass@123') {
    const email = `recovery-${randomUUID()}@fincheck.local`;
    const hashedPassword = await hash(password, 12);
    const user = await prisma.user.create({
      data: { name: 'Recovery User', email, password: hashedPassword, emailVerifiedAt: new Date() },
    });
    return { user, email, password };
  }

  it('issues a hashed 6-digit code and invalidates prior active codes', async () => {
    const { user, email } = await createTestUser();
    const unknownEmail = `missing-${randomUUID()}@fincheck.local`;

    const unknownRes = await postForgot({ email: unknownEmail }).expect(200);
    const firstRes = await postForgot({ email }).expect(200);
    expect(firstRes.body).toEqual(unknownRes.body);
    expect(typeof firstRes.body.message).toBe('string');
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].code).toMatch(/^\d{6}$/);
    expect(sentMessages[0].expiresInMinutes).toBe(15);

    const firstRow = await prisma.passwordResetCode.findFirstOrThrow({ where: { userId: user.id } });
    const expectedFirstHash = createHash('sha256').update(`${user.id}:${sentMessages[0].code}`).digest('hex');
    expect(firstRow.codeHash).toBe(expectedFirstHash);
    expect(firstRow.codeHash).not.toBe(sentMessages[0].code);
    expect(firstRow.attempts).toBe(0);
    expect(firstRow.consumedAt).toBeNull();
    const ttlMs = firstRow.expiresAt.getTime() - firstRow.createdAt.getTime();
    expect(ttlMs).toBeGreaterThanOrEqual(14 * 60_000);
    expect(ttlMs).toBeLessThanOrEqual(16 * 60_000);

    await postForgot({ email }).expect(200);
    expect(sentMessages).toHaveLength(2);
    const refreshedFirst = await prisma.passwordResetCode.findUniqueOrThrow({ where: { id: firstRow.id } });
    expect(refreshedFirst.consumedAt).not.toBeNull();
    const activeRows = await prisma.passwordResetCode.findMany({ where: { userId: user.id, consumedAt: null } });
    expect(activeRows).toHaveLength(1);

    await prisma.user.delete({ where: { id: user.id } });
    expect(await prisma.passwordResetCode.count({ where: { userId: user.id } })).toBe(0);
  });

  it('returns identical 200 without persisting or sending for unknown email', async () => {
    const { email: registeredEmail } = await createTestUser();
    const knownRes = await postForgot({ email: registeredEmail }).expect(200);
    sentMessages.length = 0;
    sendResetCode.mockClear();

    const unknownEmail = `nobody-${randomUUID()}@fincheck.local`;
    const beforeCount = await prisma.passwordResetCode.count();
    const unknownRes = await postForgot({ email: unknownEmail }).expect(200);

    expect(unknownRes.body).toEqual(knownRes.body);
    expect(await prisma.passwordResetCode.count()).toBe(beforeCount);
    expect(sendResetCode).not.toHaveBeenCalled();
  });

  it('resets the password and rejects the previous password on signin', async () => {
    const { user, email, password: oldPassword } = await createTestUser('Initial@123');
    await postForgot({ email }).expect(200);
    const code = sentMessages[0].code;

    const newPassword = 'UpdatedPassword@2026';
    const resetRes = await postReset({ email, code, password: newPassword }).expect(200);
    expect(typeof resetRes.body.message).toBe('string');

    const row = await prisma.passwordResetCode.findFirstOrThrow({ where: { userId: user.id } });
    expect(row.consumedAt).not.toBeNull();

    await request(app.getHttpServer()).post(signinPath).send({ email, password: oldPassword }).expect(401);
    const signinRes = await request(app.getHttpServer()).post(signinPath).send({ email, password: newPassword }).expect(200);
    expect(typeof signinRes.body.accessToken).toBe('string');
  });

  it('switches reset mailers through startup configuration', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fincheck-outbox-'));
    const outboxPath = path.join(tempDir, 'outbox.jsonl');
    const { instance: outboxApp, db: outboxDb } = await bootApp(
      { PASSWORD_RESET_MAILER: 'local-outbox', PASSWORD_RESET_OUTBOX_PATH: outboxPath },
      false,
    );
    try {
      const email = `outbox-${randomUUID()}@fincheck.local`;
      await outboxDb.user.create({
        data: { name: 'Outbox User', email, password: await hash('StartPass@123', 12) },
      });
      const outboxRes = await request(outboxApp.getHttpServer()).post(forgotPath).send({ email }).expect(200);
      const lines = fs.readFileSync(outboxPath, 'utf8').trim().split('\n');
      expect(lines).toHaveLength(1);
      const entry = JSON.parse(lines[0]) as { to: string; code: string; expiresInMinutes: number };
      expect(entry.to).toBe(email);
      expect(entry.code).toMatch(/^\d{6}$/);
      expect(entry.expiresInMinutes).toBe(15);

      const receivedSmtp: string[] = [];
      const smtpServer = net.createServer(socket => {
        socket.write('220 localhost ESMTP\r\n');
        let inData = false;
        let buffer = '';
        socket.on('data', chunk => {
          buffer += chunk.toString('utf8');
          if (inData) {
            if (buffer.includes('\r\n.\r\n')) {
              receivedSmtp.push(buffer);
              buffer = '';
              inData = false;
              socket.write('250 2.0.0 Queued\r\n');
            }
            return;
          }
          let idx = buffer.indexOf('\r\n');
          while (idx !== -1) {
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const upper = line.toUpperCase();
            if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
              socket.write('250-localhost\r\n250 OK\r\n');
            } else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) {
              socket.write('250 OK\r\n');
            } else if (upper === 'DATA') {
              inData = true;
              socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
              break;
            } else if (upper === 'QUIT') {
              socket.write('221 Bye\r\n');
              socket.end();
            }
            idx = buffer.indexOf('\r\n');
          }
        });
      });
      await new Promise<void>(resolve => smtpServer.listen(0, '127.0.0.1', resolve));
      const port = (smtpServer.address() as net.AddressInfo).port;

      const { instance: smtpApp, db: smtpDb } = await bootApp(
        {
          PASSWORD_RESET_MAILER: 'smtp',
          PASSWORD_RESET_SMTP_HOST: '127.0.0.1',
          PASSWORD_RESET_SMTP_PORT: String(port),
          PASSWORD_RESET_SMTP_FROM: 'noreply@fincheck.local',
          PASSWORD_RESET_SMTP_SECURE: 'false',
          PASSWORD_RESET_SMTP_REQUIRE_TLS: 'false',
          PASSWORD_RESET_SMTP_USER: undefined,
          PASSWORD_RESET_SMTP_PASS: undefined,
        },
        false,
      );
      try {
        const smtpEmail = `smtp-${randomUUID()}@fincheck.local`;
        await smtpDb.user.create({
          data: { name: 'SMTP User', email: smtpEmail, password: await hash('StartPass@123', 12) },
        });
        const smtpRes = await request(smtpApp.getHttpServer()).post(forgotPath).send({ email: smtpEmail }).expect(200);
        expect(smtpRes.body).toEqual(outboxRes.body);
        expect(receivedSmtp).toHaveLength(1);
        expect(receivedSmtp[0]).toMatch(/\b\d{6}\b/);
      } finally {
        await smtpApp.close();
        await new Promise<void>(resolve => smtpServer.close(() => resolve()));
      }
    } finally {
      await outboxApp.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('validates email, 6-digit code format, and password minimum length', async () => {
    const { user, email } = await createTestUser('KeepThis@123');
    const beforeUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });

    await postForgot({ email: 'not-an-email' }).expect(400);
    await postReset({ email: 'bad', code: '123456', password: 'ValidPassword1' }).expect(400);
    for (const badCode of ['12345', 'abcdef', '1234567']) {
      await postReset({ email, code: badCode, password: 'ValidPassword1' }).expect(400);
    }
    await postReset({ email, code: '123456', password: 'short7!' }).expect(400);

    const afterUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(afterUser.password).toBe(beforeUser.password);
  });

  it('locks a code after five wrong attempts', async () => {
    const { user, email, password: oldPassword } = await createTestUser('Original@123');
    await postForgot({ email }).expect(200);
    const genuineCode = sentMessages[0].code;
    const wrongCode = genuineCode === '000000' ? '999999' : '000000';

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await postReset({ email, code: wrongCode, password: 'AttemptedNewPass@123' }).expect(400);
      const row = await prisma.passwordResetCode.findFirstOrThrow({ where: { userId: user.id } });
      expect(row.attempts).toBe(attempt);
      if (attempt < 5) {
        expect(row.consumedAt).toBeNull();
      } else {
        expect(row.consumedAt).not.toBeNull();
      }
    }

    await postReset({ email, code: genuineCode, password: 'AttemptedNewPass@123' }).expect(400);

    await request(app.getHttpServer()).post(signinPath).send({ email, password: oldPassword }).expect(200);
  });

  it('rejects replayed, superseded, and expired codes', async () => {
    const { user, email } = await createTestUser('Original@123');
    const initialUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });

    await postForgot({ email }).expect(200);
    const firstCode = sentMessages[0].code;

    await postForgot({ email }).expect(200);
    const secondCode = sentMessages[1].code;

    await postReset({ email, code: firstCode, password: 'SupersededTry@123' }).expect(400);
    const afterSuperseded = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(afterSuperseded.password).toBe(initialUser.password);
    await request(app.getHttpServer()).post(signinPath).send({ email, password: 'Original@123' }).expect(200);

    await postReset({ email, code: secondCode, password: 'FirstValidReset@123' }).expect(200);
    const afterValidReset = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(afterValidReset.password).not.toBe(initialUser.password);

    await postReset({ email, code: secondCode, password: 'ReplayTry@123' }).expect(400);
    const afterReplay = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(afterReplay.password).toBe(afterValidReset.password);

    await postForgot({ email }).expect(200);
    const thirdCode = sentMessages[2].code;
    await prisma.passwordResetCode.updateMany({
      where: { userId: user.id, consumedAt: null },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });

    await postReset({ email, code: thirdCode, password: 'ExpiredTry@123' }).expect(400);
    const afterExpired = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(afterExpired.password).toBe(afterValidReset.password);

    await request(app.getHttpServer()).post(signinPath).send({ email, password: 'FirstValidReset@123' }).expect(200);
  });

  it('enforces forgot-password and reset-password rate limits', async () => {
    const forgotEmail = `ratelimit-forgot-${randomUUID()}@fincheck.local`;
    for (let i = 0; i < 5; i += 1) {
      await request(app.getHttpServer())
        .post(forgotPath)
        .set('X-Forwarded-For', '203.0.113.10')
        .send({ email: forgotEmail })
        .expect(200);
    }
    await request(app.getHttpServer())
      .post(forgotPath)
      .set('X-Forwarded-For', '203.0.113.10')
      .send({ email: forgotEmail })
      .expect(429);

    const resetEmail = `ratelimit-reset-${randomUUID()}@fincheck.local`;
    for (let i = 0; i < 10; i += 1) {
      await request(app.getHttpServer())
        .post(resetPath)
        .set('X-Forwarded-For', '203.0.113.11')
        .send({ email: resetEmail, code: '123456', password: 'NewPassword@123' })
        .expect(400);
    }
    await request(app.getHttpServer())
      .post(resetPath)
      .set('X-Forwarded-For', '203.0.113.11')
      .send({ email: resetEmail, code: '123456', password: 'NewPassword@123' })
      .expect(429);
  });

  it('rolls back or consumes the code and returns 503 when mailer fails', async () => {
    const { user, email } = await createTestUser();
    sendResetCode.mockRejectedValueOnce(new Error('SMTP connection refused'));

    await request(app.getHttpServer())
      .post(forgotPath)
      .set('X-Forwarded-For', '203.0.113.55')
      .send({ email })
      .expect(503);

    const activeCount = await prisma.passwordResetCode.count({
      where: { userId: user.id, consumedAt: null },
    });
    expect(activeCount).toBe(0);
  });

  it('serializes concurrent consumption of the same reset code', async () => {
    const { email } = await createTestUser('StartPass@123');
    await request(app.getHttpServer())
      .post(forgotPath)
      .set('X-Forwarded-For', '203.0.113.77')
      .send({ email })
      .expect(200);
    const code = sentMessages[0].code;

    const [resA, resB] = await Promise.all([
      request(app.getHttpServer())
        .post(resetPath)
        .set('X-Forwarded-For', '203.0.113.78')
        .send({ email, code, password: 'WinnerPasswordA@123' }),
      request(app.getHttpServer())
        .post(resetPath)
        .set('X-Forwarded-For', '203.0.113.79')
        .send({ email, code, password: 'WinnerPasswordB@123' }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 400]);

    const winningPassword = resA.status === 200 ? 'WinnerPasswordA@123' : 'WinnerPasswordB@123';
    const losingPassword = resA.status === 200 ? 'WinnerPasswordB@123' : 'WinnerPasswordA@123';

    await request(app.getHttpServer()).post(signinPath).send({ email, password: winningPassword }).expect(200);
    await request(app.getHttpServer()).post(signinPath).send({ email, password: losingPassword }).expect(401);
  });

  it('omits plaintext reset codes and passwords from logs', async () => {
    const logged: string[] = [];
    const recordLog = (...args: unknown[]) => {
      logged.push(args.map(item => (typeof item === 'string' ? item : JSON.stringify(item))).join(' '));
    };
    const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(recordLog);
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(recordLog);
    const errSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(recordLog);

    try {
      const { email } = await createTestUser('SecretBefore@123');
      let failedDeliveryCode = '';
      sendResetCode.mockImplementationOnce(async msg => {
        failedDeliveryCode = msg.code;
        throw new Error('SMTP transport failed');
      });

      await request(app.getHttpServer())
        .post(forgotPath)
        .set('X-Forwarded-For', '203.0.113.90')
        .send({ email })
        .expect(503);

      await request(app.getHttpServer())
        .post(forgotPath)
        .set('X-Forwarded-For', '203.0.113.90')
        .send({ email })
        .expect(200);
      const code = sentMessages[0].code;
      const wrongCode = code === '654321' ? '123456' : '654321';
      const rejectedPassword = 'RejectedSecretPassword@321';
      const secretNewPassword = 'UltraSecretPassword@987';

      await request(app.getHttpServer())
        .post(resetPath)
        .set('X-Forwarded-For', '203.0.113.90')
        .send({ email, code: wrongCode, password: rejectedPassword })
        .expect(400);

      await request(app.getHttpServer())
        .post(resetPath)
        .set('X-Forwarded-For', '203.0.113.90')
        .send({ email, code, password: secretNewPassword })
        .expect(200);

      const combined = logged.join('\n');
      expect(combined).toContain('password_reset_delivery_failed');
      expect(combined).toContain('password_reset_requested');
      expect(combined).toContain('password_reset_rejected');
      expect(combined).toContain('password_reset_completed');
      expect(failedDeliveryCode).toMatch(/^\d{6}$/);
      expect(combined).not.toContain(failedDeliveryCode);
      expect(combined).not.toContain(code);
      expect(combined).not.toContain(wrongCode);
      expect(combined).not.toContain(rejectedPassword);
      expect(combined).not.toContain(secretNewPassword);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('revokes prior sessions via tokenVersion and passwordChangedAt after password reset', async () => {
    const { user, email, password } = await createTestUser('SessionBefore@123');
    const loginRes = await request(app.getHttpServer())
      .post(signinPath)
      .send({ email, password })
      .expect(200);
    const oldToken = loginRes.body.accessToken as string;

    await request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${oldToken}`)
      .expect(200);

    await postForgot({ email }).expect(200);
    const code = sentMessages[0].code;

    // Requesting a reset must not lock out or revoke the active session yet.
    await request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${oldToken}`)
      .expect(200);

    await postReset({ email, code, password: 'SessionAfter@456' }).expect(200);

    const updatedUser = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { tokenVersion: true, passwordChangedAt: true },
    });
    expect(updatedUser.tokenVersion).toBe(1);
    expect(updatedUser.passwordChangedAt).toBeInstanceOf(Date);

    await request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${oldToken}`)
      .expect(401);

    const nextLoginRes = await request(app.getHttpServer())
      .post(signinPath)
      .send({ email, password: 'SessionAfter@456' })
      .expect(200);
    await request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${nextLoginRes.body.accessToken as string}`)
      .expect(200);
  });

  it('rejects reusing the current password without consuming the valid recovery code', async () => {
    const { user, email, password } = await createTestUser('SamePassCheck@123');
    await postForgot({ email }).expect(200);
    const code = sentMessages[0].code;

    const sameRes = await postReset({ email, code, password }).expect(400);
    expect(sameRes.body.message).toBe('New password must be different from your current password.');

    const unchangedUser = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { tokenVersion: true, passwordChangedAt: true },
    });
    expect(unchangedUser.tokenVersion).toBe(0);
    expect(unchangedUser.passwordChangedAt).toBeNull();

    await postReset({ email, code, password: 'DifferentPass@789' }).expect(200);
    await request(app.getHttpServer())
      .post(signinPath)
      .send({ email, password: 'DifferentPass@789' })
      .expect(200);
  });
});
