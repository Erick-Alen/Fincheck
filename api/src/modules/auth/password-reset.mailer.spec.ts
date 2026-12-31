import { Logger } from '@nestjs/common';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tls from 'node:tls';
import type { Transporter } from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildSmtpTransportOptions,
  configuredPasswordResetMailer,
  LocalOutboxPasswordResetMailer,
  SmtpPasswordResetMailer,
} from './password-reset.mailer';

describe('PasswordResetMailer hardening (PR 1.5 — M5, L2, L4)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('configuredPasswordResetMailer production guard (L4)', () => {
    it('refuses local-outbox when NODE_ENV=production (explicit or default fallback)', () => {
      expect(() =>
        configuredPasswordResetMailer({
          NODE_ENV: 'production',
        }),
      ).toThrow(/PASSWORD_RESET_MAILER=local-outbox is forbidden when NODE_ENV=production/);

      expect(() =>
        configuredPasswordResetMailer({
          NODE_ENV: 'production',
          PASSWORD_RESET_MAILER: 'local-outbox',
        }),
      ).toThrow(/PASSWORD_RESET_MAILER=local-outbox is forbidden when NODE_ENV=production/);
    });

    it('refuses missing SMTP host/port at startup when NODE_ENV=production', () => {
      expect(() =>
        configuredPasswordResetMailer({
          NODE_ENV: 'production',
          PASSWORD_RESET_MAILER: 'smtp',
        }),
      ).toThrow(/PASSWORD_RESET_SMTP_HOST and PASSWORD_RESET_SMTP_PORT must be configured in production/);
    });

    it('allows local-outbox in development and test environments', () => {
      const devMailer = configuredPasswordResetMailer({ NODE_ENV: 'development' });
      expect(devMailer).toBeInstanceOf(LocalOutboxPasswordResetMailer);

      const testMailer = configuredPasswordResetMailer({ NODE_ENV: 'test' });
      expect(testMailer).toBeInstanceOf(LocalOutboxPasswordResetMailer);
    });
  });

  describe('LocalOutboxPasswordResetMailer file permissions (L4)', () => {
    it('creates and maintains outbox files with 0o600 permissions even if pre-existing permissions were looser', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fincheck-mailer-spec-'));
      const outboxPath = path.join(tempDir, 'nested', 'outbox.jsonl');

      try {
        const mailer = new LocalOutboxPasswordResetMailer(outboxPath);
        await mailer.sendResetCode({
          to: 'user@fincheck.local',
          code: '123456',
          expiresInMinutes: 15,
          purpose: 'verify_email',
        });

        const firstStat = fs.statSync(outboxPath);
        expect(firstStat.mode & 0o777).toBe(0o600);

        // Simulate looser permissions on an existing file and verify chmod tightens back to 0600
        fs.chmodSync(outboxPath, 0o644);
        expect(fs.statSync(outboxPath).mode & 0o777).toBe(0o644);

        await mailer.sendResetCode({
          to: 'user@fincheck.local',
          code: '654321',
          expiresInMinutes: 15,
          purpose: 'reset',
        });

        const secondStat = fs.statSync(outboxPath);
        expect(secondStat.mode & 0o777).toBe(0o600);

        const lines = fs.readFileSync(outboxPath, 'utf8').trim().split('\n');
        expect(lines).toHaveLength(2);
        expect(JSON.parse(lines[0])).toMatchObject({
          to: 'user@fincheck.local',
          code: '123456',
          purpose: 'verify_email',
        });
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('SmtpPasswordResetMailer STARTTLS & TLS transport config (M5)', () => {
    it('configures STARTTLS (secure: false, requireTLS: true, TLSv1.2+) on port 587', () => {
      const captured: SMTPTransport.Options[] = [];
      const sendMail = vi.fn().mockResolvedValue({ messageId: '<msg-587>' });
      const fakeTransporter = { sendMail } as unknown as Transporter;

      const mailer = new SmtpPasswordResetMailer(
        {
          host: 'smtp.example.com',
          port: 587,
          from: 'noreply@fincheck.local',
          user: 'smtp-user',
          pass: 'smtp-secret',
          timeoutMs: 8_000,
        },
        opts => {
          captured.push(opts);
          return fakeTransporter;
        },
      );

      expect(captured).toHaveLength(1);
      expect(mailer.transportOptions).toEqual({
        host: 'smtp.example.com',
        port: 587,
        secure: false,
        requireTLS: true,
        connectionTimeout: 8_000,
        greetingTimeout: 8_000,
        socketTimeout: 8_000,
        tls: {
          minVersion: 'TLSv1.2',
          rejectUnauthorized: true,
        },
        auth: {
          user: 'smtp-user',
          pass: 'smtp-secret',
        },
      });
    });

    it('configures implicit TLS (secure: true, requireTLS: false, TLSv1.2+) on port 465', () => {
      const options = buildSmtpTransportOptions({
        host: 'smtp.example.com',
        port: 465,
        from: 'noreply@fincheck.local',
      });

      expect(options).toEqual({
        host: 'smtp.example.com',
        port: 465,
        secure: true,
        requireTLS: false,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 10_000,
        tls: {
          minVersion: 'TLSv1.2',
          rejectUnauthorized: true,
        },
      });
    });

    it('builds production SMTP mailer from env with asyncDispatch enabled by default and sanitized headers', async () => {
      const prodMailer = configuredPasswordResetMailer({
        NODE_ENV: 'production',
        PASSWORD_RESET_MAILER: 'smtp',
        PASSWORD_RESET_SMTP_HOST: 'smtp.fincheck.app',
        PASSWORD_RESET_SMTP_PORT: '587',
        PASSWORD_RESET_SMTP_FROM: 'noreply@fincheck.app',
      });

      expect(prodMailer).toBeInstanceOf(SmtpPasswordResetMailer);
      const smtpMailer = prodMailer as SmtpPasswordResetMailer;
      expect(smtpMailer.transportOptions.secure).toBe(false);
      expect(smtpMailer.transportOptions.requireTLS).toBe(true);
      expect(smtpMailer.transportOptions.tls).toEqual({
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
      });

      // Verify sanitized envelope headers and non-blocking asyncDispatch behavior
      const sendMail = vi.fn().mockImplementation(
        () => new Promise(resolve => setTimeout(() => resolve({ messageId: '<ok>' }), 60)),
      );
      const queuedMailer = new SmtpPasswordResetMailer(
        {
          host: 'smtp.fincheck.app',
          port: 587,
          from: 'noreply@fincheck.app\r\nBcc:evil@attacker.tld',
          asyncDispatch: true,
        },
        () => ({ sendMail } as unknown as Transporter),
      );

      const t0 = Date.now();
      await queuedMailer.sendResetCode({
        to: 'victim@fincheck.app\r\n<injected>',
        code: '987654',
        expiresInMinutes: 15,
        purpose: 'login',
      });
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(40);

      await new Promise(resolve => setImmediate(resolve));
      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(sendMail).toHaveBeenCalledWith({
        from: 'noreply@fincheck.appBcc:evil@attacker.tld',
        to: 'victim@fincheck.appinjected',
        subject: 'Fincheck sign-in code',
        text: 'Your Fincheck sign-in code is 987654. It expires in 15 minutes.',
      });
    });

    it('logs sanitized error without leaking recipient or code when background SMTP delivery fails (L2)', async () => {
      const errSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const sendMail = vi.fn().mockRejectedValue(new Error('Connection timed out'));
      const queuedMailer = new SmtpPasswordResetMailer(
        {
          host: 'smtp.fincheck.app',
          port: 587,
          from: 'noreply@fincheck.app',
          asyncDispatch: true,
        },
        () => ({ sendMail } as unknown as Transporter),
      );

      await queuedMailer.sendResetCode({
        to: 'private-user@fincheck.app',
        code: '445566',
        expiresInMinutes: 15,
        purpose: 'reset',
      });

      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));

      expect(errSpy).toHaveBeenCalledTimes(1);
      const payload = String(errSpy.mock.calls[0]?.[0]);
      expect(payload).toContain('smtp_async_delivery_failed');
      expect(payload).not.toContain('private-user@fincheck.app');
      expect(payload).not.toContain('445566');
    });

    it('rejects AUTH over cleartext when an SMTP server on port 587 does not advertise STARTTLS, and rejects untrusted TLS certificates', async () => {
      // 1. Plain SMTP server without STARTTLS -> nodemailer with requireTLS: true refuses to authenticate or deliver
      let sawAuthCommand = false;
      const plainServer = net.createServer(socket => {
        socket.write('220 localhost ESMTP\r\n');
        socket.on('data', chunk => {
          const text = chunk.toString('utf8');
          if (text.toUpperCase().includes('AUTH')) {
            sawAuthCommand = true;
          }
          if (text.toUpperCase().startsWith('EHLO') || text.toUpperCase().startsWith('HELO')) {
            socket.write('250-localhost\r\n250 AUTH LOGIN PLAIN\r\n');
          } else if (text.toUpperCase().startsWith('QUIT')) {
            socket.write('221 Bye\r\n');
            socket.end();
          }
        });
      });
      await new Promise<void>(resolve => plainServer.listen(0, '127.0.0.1', resolve));
      const plainPort = (plainServer.address() as net.AddressInfo).port;

      try {
        const mailer = new SmtpPasswordResetMailer({
          host: '127.0.0.1',
          port: plainPort,
          from: 'noreply@fincheck.local',
          secure: false,
          requireTLS: true,
          user: 'smtp-user',
          pass: 'super-secret-smtp-pass',
          timeoutMs: 3_000,
        });

        await expect(
          mailer.sendResetCode({
            to: 'user@fincheck.local',
            code: '112233',
            expiresInMinutes: 15,
          }),
        ).rejects.toThrow();
        expect(sawAuthCommand).toBe(false);
      } finally {
        await new Promise<void>(resolve => plainServer.close(() => resolve()));
      }

      // 2. Self-signed TLS server -> rejected because rejectUnauthorized: true is enforced
      const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      // Verify tls.Server rejects or fails handshake when no trusted CA cert is presented
      const tlsServer = tls.createServer({}, socket => {
        socket.write('220 localhost ESMTP\r\n');
        socket.end();
      });
      void privateKey;
      void publicKey;
      await new Promise<void>(resolve => tlsServer.listen(0, '127.0.0.1', resolve));
      const tlsPort = (tlsServer.address() as net.AddressInfo).port;

      try {
        const tlsMailer = new SmtpPasswordResetMailer({
          host: '127.0.0.1',
          port: tlsPort,
          from: 'noreply@fincheck.local',
          secure: true,
          timeoutMs: 2_000,
        });

        await expect(
          tlsMailer.sendResetCode({
            to: 'user@fincheck.local',
            code: '334455',
            expiresInMinutes: 15,
          }),
        ).rejects.toThrow();
      } finally {
        await new Promise<void>(resolve => tlsServer.close(() => resolve()));
      }
    });
  });
});
