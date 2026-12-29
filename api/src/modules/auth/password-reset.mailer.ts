import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import * as tls from 'node:tls';

export interface PasswordResetMessage {
  to: string;
  code: string;
  expiresInMinutes: number;
  purpose?: 'reset' | 'login' | 'delete' | 'verify_email';
}

export abstract class PasswordResetMailer {
  abstract sendResetCode(message: PasswordResetMessage): Promise<void>;
}

const DEFAULT_OUTBOX_PATH = '/tmp/fincheck-password-reset-outbox.jsonl';
const DEFAULT_SMTP_TIMEOUT_MS = 10_000;

export class LocalOutboxPasswordResetMailer extends PasswordResetMailer {
  constructor(private readonly outboxPath: string) {
    super();
  }

  async sendResetCode(message: PasswordResetMessage): Promise<void> {
    await fs.promises.mkdir(path.dirname(this.outboxPath), { recursive: true });
    const line = JSON.stringify({
      to: message.to,
      code: message.code,
      expiresInMinutes: message.expiresInMinutes,
      purpose: message.purpose ?? 'reset',
      sentAt: new Date().toISOString(),
    });
    await fs.promises.appendFile(this.outboxPath, `${line}\n`, 'utf8');
  }
}

export interface SmtpMailerConfig {
  host: string;
  port: number;
  from: string;
  secure: boolean;
  user?: string;
  pass?: string;
  timeoutMs?: number;
}

export class SmtpPasswordResetMailer extends PasswordResetMailer {
  constructor(private readonly config: SmtpMailerConfig) {
    super();
  }

  async sendResetCode(message: PasswordResetMessage): Promise<void> {
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_SMTP_TIMEOUT_MS;
    const socket = this.config.secure
      ? tls.connect({ host: this.config.host, port: this.config.port })
      : net.createConnection({ host: this.config.host, port: this.config.port });

    let buffer = '';
    const readReply = (): Promise<{ code: number; text: string }> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error('SMTP timeout'));
        }, timeoutMs);

        const tryParse = () => {
          const lines = buffer.split('\r\n');
          for (let i = 0; i < lines.length - 1; i += 1) {
            const line = lines[i];
            if (/^\d{3} /.test(line)) {
              const consumed = lines.slice(0, i + 1).join('\r\n');
              buffer = lines.slice(i + 1).join('\r\n');
              cleanup();
              resolve({ code: Number(line.slice(0, 3)), text: consumed });
              return true;
            }
          }
          return false;
        };

        const onData = (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          tryParse();
        };
        const onError = (err: Error) => {
          cleanup();
          reject(err);
        };
        const onClose = () => {
          cleanup();
          reject(new Error('SMTP connection closed unexpectedly'));
        };
        const cleanup = () => {
          clearTimeout(timer);
          socket.off('data', onData);
          socket.off('error', onError);
          socket.off('close', onClose);
        };

        if (tryParse()) return;
        socket.on('data', onData);
        socket.on('error', onError);
        socket.on('close', onClose);
      });

    const command = async (line: string, expectedPrefix: number) => {
      socket.write(`${line}\r\n`);
      const reply = await readReply();
      if (Math.floor(reply.code / 100) !== expectedPrefix) {
        throw new Error(`SMTP command rejected with ${reply.code}`);
      }
    };

    const sanitizeHeader = (val: string) => val.replace(/[\r\n<>]/g, '');

    try {
      const greeting = await readReply();
      if (Math.floor(greeting.code / 100) !== 2) {
        throw new Error(`SMTP greeting rejected with ${greeting.code}`);
      }
      await command('EHLO fincheck.local', 2);
      if (this.config.user && this.config.pass) {
        await command('AUTH LOGIN', 3);
        await command(Buffer.from(this.config.user, 'utf8').toString('base64'), 3);
        await command(Buffer.from(this.config.pass, 'utf8').toString('base64'), 2);
      }
      const fromAddr = sanitizeHeader(this.config.from);
      const toAddr = sanitizeHeader(message.to);
      await command(`MAIL FROM:<${fromAddr}>`, 2);
      await command(`RCPT TO:<${toAddr}>`, 2);
      await command('DATA', 3);
      const subject =
        message.purpose === 'login'
          ? 'Subject: Fincheck sign-in code'
          : message.purpose === 'delete'
            ? 'Subject: Fincheck account deletion code'
            : message.purpose === 'verify_email'
              ? 'Subject: Fincheck email verification code'
              : 'Subject: Fincheck password recovery code';
      const line =
        message.purpose === 'login'
          ? `Your Fincheck sign-in code is ${message.code}. It expires in ${message.expiresInMinutes} minutes.`
          : message.purpose === 'delete'
            ? `Your Fincheck account deletion confirmation code is ${message.code}. It expires in ${message.expiresInMinutes} minutes.`
            : message.purpose === 'verify_email'
              ? `Your Fincheck email verification code is ${message.code}. It expires in ${message.expiresInMinutes} minutes.`
              : `Your Fincheck verification code is ${message.code}. It expires in ${message.expiresInMinutes} minutes.`;
      const body = [
        `From: <${fromAddr}>`,
        `To: <${toAddr}>`,
        subject,
        'Content-Type: text/plain; charset=utf-8',
        '',
        line,
        '.',
      ].join('\r\n');
      await command(body, 2);
      socket.write('QUIT\r\n');
      socket.end();
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }
}

export function configuredPasswordResetMailer(environment: NodeJS.ProcessEnv = process.env): PasswordResetMailer {
  const mode = (environment.PASSWORD_RESET_MAILER ?? 'local-outbox').trim().toLowerCase();
  if (mode === 'local-outbox') {
    const outboxPath = environment.PASSWORD_RESET_OUTBOX_PATH?.trim() || DEFAULT_OUTBOX_PATH;
    return new LocalOutboxPasswordResetMailer(outboxPath);
  }
  if (mode === 'smtp') {
    const host = environment.PASSWORD_RESET_SMTP_HOST?.trim();
    const port = Number(environment.PASSWORD_RESET_SMTP_PORT ?? '587');
    const from = environment.PASSWORD_RESET_SMTP_FROM?.trim() || 'noreply@fincheck.local';
    if (!host || !Number.isInteger(port) || port <= 0) {
      return {
        async sendResetCode() {
          throw new Error('PASSWORD_RESET_SMTP_HOST and PASSWORD_RESET_SMTP_PORT must be configured');
        },
      };
    }
    return new SmtpPasswordResetMailer({
      host,
      port,
      from,
      secure: environment.PASSWORD_RESET_SMTP_SECURE === 'true' || port === 465,
      user: environment.PASSWORD_RESET_SMTP_USER?.trim() || undefined,
      pass: environment.PASSWORD_RESET_SMTP_PASS || undefined,
    });
  }
  return {
    async sendResetCode() {
      throw new Error(`Unsupported PASSWORD_RESET_MAILER: ${mode}`);
    },
  };
}
