import { Logger } from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport';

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
const OUTBOX_FILE_MODE = 0o600;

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
    await fs.promises.appendFile(this.outboxPath, `${line}\n`, {
      encoding: 'utf8',
      mode: OUTBOX_FILE_MODE,
    });
    await fs.promises.chmod(this.outboxPath, OUTBOX_FILE_MODE);
  }
}

export interface SmtpMailerConfig {
  host: string;
  port: number;
  from: string;
  secure?: boolean;
  requireTLS?: boolean;
  rejectUnauthorized?: boolean;
  user?: string;
  pass?: string;
  timeoutMs?: number;
  asyncDispatch?: boolean;
}

function sanitizeHeader(val: string): string {
  return val.replace(/[\r\n<>]/g, '').trim();
}

function formatSubject(purpose: PasswordResetMessage['purpose']): string {
  switch (purpose) {
    case 'login':
      return 'Fincheck sign-in code';
    case 'delete':
      return 'Fincheck account deletion code';
    case 'verify_email':
      return 'Fincheck email verification code';
    default:
      return 'Fincheck password recovery code';
  }
}

function formatBody(message: PasswordResetMessage): string {
  switch (message.purpose) {
    case 'login':
      return `Your Fincheck sign-in code is ${message.code}. It expires in ${message.expiresInMinutes} minutes.`;
    case 'delete':
      return `Your Fincheck account deletion confirmation code is ${message.code}. It expires in ${message.expiresInMinutes} minutes.`;
    case 'verify_email':
      return `Your Fincheck email verification code is ${message.code}. It expires in ${message.expiresInMinutes} minutes.`;
    default:
      return `Your Fincheck verification code is ${message.code}. It expires in ${message.expiresInMinutes} minutes.`;
  }
}

export function buildSmtpTransportOptions(config: SmtpMailerConfig): SMTPTransport.Options {
  const timeoutMs = config.timeoutMs ?? DEFAULT_SMTP_TIMEOUT_MS;
  const secure = config.secure ?? config.port === 465;
  const requireTLS = config.requireTLS ?? !secure;
  const rejectUnauthorized = config.rejectUnauthorized ?? true;

  return {
    host: config.host,
    port: config.port,
    secure,
    requireTLS,
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    tls: {
      minVersion: 'TLSv1.2',
      rejectUnauthorized,
    },
    ...(config.user && config.pass
      ? {
          auth: {
            user: config.user,
            pass: config.pass,
          },
        }
      : {}),
  };
}

export class SmtpPasswordResetMailer extends PasswordResetMailer {
  private readonly logger = new Logger(SmtpPasswordResetMailer.name);
  public readonly transportOptions: SMTPTransport.Options;
  private readonly transporter: Transporter;

  constructor(
    private readonly config: SmtpMailerConfig,
    createTransport: (options: SMTPTransport.Options) => Transporter = options =>
      nodemailer.createTransport(options),
  ) {
    super();
    this.transportOptions = buildSmtpTransportOptions(config);
    this.transporter = createTransport(this.transportOptions);
  }

  private async deliverNow(message: PasswordResetMessage): Promise<void> {
    const fromAddr = sanitizeHeader(this.config.from);
    const toAddr = sanitizeHeader(message.to);
    await this.transporter.sendMail({
      from: fromAddr,
      to: toAddr,
      subject: formatSubject(message.purpose),
      text: formatBody(message),
    });
  }

  async sendResetCode(message: PasswordResetMessage): Promise<void> {
    if (this.config.asyncDispatch) {
      setImmediate(() => {
        void this.deliverNow(message).catch((err: unknown) => {
          this.logger.error(
            JSON.stringify({
              event: 'smtp_async_delivery_failed',
              purpose: message.purpose ?? 'reset',
              reason: err instanceof Error ? err.message : 'unknown',
            }),
          );
        });
      });
      return;
    }

    await this.deliverNow(message);
  }
}

export { SmtpPasswordResetMailer as NodemailerSmtpPasswordResetMailer };

export function configuredPasswordResetMailer(environment: NodeJS.ProcessEnv = process.env): PasswordResetMailer {
  const isProduction = (environment.NODE_ENV ?? '').trim().toLowerCase() === 'production';
  const rawMode = environment.PASSWORD_RESET_MAILER?.trim().toLowerCase();
  const mode = rawMode || 'local-outbox';

  if (mode === 'local-outbox') {
    if (isProduction) {
      throw new Error(
        'PASSWORD_RESET_MAILER=local-outbox is forbidden when NODE_ENV=production. Configure PASSWORD_RESET_MAILER=smtp with valid SMTP settings.',
      );
    }
    const outboxPath = environment.PASSWORD_RESET_OUTBOX_PATH?.trim() || DEFAULT_OUTBOX_PATH;
    return new LocalOutboxPasswordResetMailer(outboxPath);
  }

  if (mode === 'smtp') {
    const host = environment.PASSWORD_RESET_SMTP_HOST?.trim();
    const port = Number(environment.PASSWORD_RESET_SMTP_PORT ?? '587');
    const from = environment.PASSWORD_RESET_SMTP_FROM?.trim() || 'noreply@fincheck.local';
    if (!host || !Number.isInteger(port) || port <= 0) {
      if (isProduction) {
        throw new Error('PASSWORD_RESET_SMTP_HOST and PASSWORD_RESET_SMTP_PORT must be configured in production');
      }
      return {
        async sendResetCode() {
          throw new Error('PASSWORD_RESET_SMTP_HOST and PASSWORD_RESET_SMTP_PORT must be configured');
        },
      };
    }

    const secure =
      environment.PASSWORD_RESET_SMTP_SECURE !== undefined
        ? environment.PASSWORD_RESET_SMTP_SECURE.trim().toLowerCase() === 'true'
        : port === 465;
    const requireTLS =
      environment.PASSWORD_RESET_SMTP_REQUIRE_TLS !== undefined
        ? environment.PASSWORD_RESET_SMTP_REQUIRE_TLS.trim().toLowerCase() !== 'false'
        : !secure;
    const timeoutRaw = Number(environment.PASSWORD_RESET_SMTP_TIMEOUT_MS);
    const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : DEFAULT_SMTP_TIMEOUT_MS;
    const asyncDispatch =
      environment.PASSWORD_RESET_SMTP_ASYNC !== undefined
        ? environment.PASSWORD_RESET_SMTP_ASYNC.trim().toLowerCase() === 'true'
        : isProduction;

    return new SmtpPasswordResetMailer({
      host,
      port,
      from,
      secure,
      requireTLS,
      timeoutMs,
      asyncDispatch,
      user: environment.PASSWORD_RESET_SMTP_USER?.trim() || undefined,
      pass: environment.PASSWORD_RESET_SMTP_PASS || undefined,
    });
  }

  if (isProduction) {
    throw new Error(`Unsupported PASSWORD_RESET_MAILER: ${mode}`);
  }
  return {
    async sendResetCode() {
      throw new Error(`Unsupported PASSWORD_RESET_MAILER: ${mode}`);
    },
  };
}
