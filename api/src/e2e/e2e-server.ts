import 'dotenv/config';
import { Test } from '@nestjs/testing';
import type { Request, Response } from 'express';
import { AppModule } from 'src/app.module';
import { configureApp } from 'src/app.setup';
import {
  GoogleOAuthAdapter,
  MicrosoftOAuthAdapter,
  OAuthProfile,
  OAuthProviderRegistry,
} from 'src/modules/auth/oauth.providers';
import { PasswordResetMailer, PasswordResetMessage } from 'src/modules/auth/password-reset.mailer';
import { ExpenseIntentExtractor } from 'src/modules/transaction-chat/expense-intent';
import { PrismaService } from 'src/shared/database/prisma.service';

const E2E_OAUTH_PROFILES: Record<string, OAuthProfile> = {
  'google-primary': {
    providerAccountId: 'e2e-google-1',
    verifiedEmail: 'erick.google@gmail.com',
    name: 'Erick Google',
  },
  'google-secondary': {
    providerAccountId: 'e2e-google-2',
    verifiedEmail: 'alen.erick98@gmail.com',
    name: 'Erick Alen',
  },
  'ms-primary': {
    providerAccountId: 'e2e-ms-1',
    verifiedEmail: 'erick.alen@live.com',
    name: 'Erick Live',
  },
  'ms-secondary': {
    providerAccountId: 'e2e-ms-2',
    verifiedEmail: 'erick.ms2@live.com',
    name: 'Erick MS2',
  },
  'google-unverified': {
    providerAccountId: 'e2e-google-unverified',
    verifiedEmail: null,
    name: 'Unverified',
  },
};

async function bootstrap() {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'fincheck-e2e-secret';
  process.env.STATEMENT_IMPORT_QUEUE_MODE = process.env.STATEMENT_IMPORT_QUEUE_MODE || 'inline';
  process.env.STATEMENT_IMPORT_LLM = process.env.STATEMENT_IMPORT_LLM || 'off';
  process.env.OAUTH_GOOGLE_CLIENT_ID = 'e2e-google-client-id';
  process.env.OAUTH_GOOGLE_CLIENT_SECRET = 'e2e-google-client-secret';
  process.env.OAUTH_MICROSOFT_CLIENT_ID = 'e2e-ms-client-id';
  process.env.OAUTH_MICROSOFT_CLIENT_SECRET = 'e2e-ms-client-secret';
  process.env.OAUTH_MICROSOFT_TENANT = 'consumers';

  const sentMessages: PasswordResetMessage[] = [];
  const googleAdapter = new GoogleOAuthAdapter(process.env);
  googleAdapter.exchangeCode = async ({ code }) => {
    const profile = E2E_OAUTH_PROFILES[code];
    if (!profile) {
      throw new Error(`Unknown E2E Google code: ${code}`);
    }
    return profile;
  };

  const microsoftAdapter = new MicrosoftOAuthAdapter(process.env);
  microsoftAdapter.exchangeCode = async ({ code }) => {
    const profile = E2E_OAUTH_PROFILES[code];
    if (!profile) {
      throw new Error(`Unknown E2E Microsoft code: ${code}`);
    }
    return profile;
  };

  const mod = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ExpenseIntentExtractor)
    .useValue({
      async extract({ message }: { message: string }) {
        const lower = message.toLowerCase();
        if (lower.includes('saldo') || lower.includes('balance')) {
          return { scope: 'single', kind: 'get_balance', steps: null };
        }
        if (lower.includes('almoço') && lower.includes('30')) {
          return {
            scope: 'single',
            kind: 'create_expense',
            name: 'Almoço',
            amountCents: 3000,
            dateText: 'hoje',
            accountName: 'Main Checking',
            categoryName: 'Food',
            steps: null,
          };
        }
        throw new Error('Unsupported E2E copilot message');
      },
    })
    .overrideProvider(PasswordResetMailer)
    .useValue({
      async sendResetCode(message: PasswordResetMessage) {
        sentMessages.push(message);
      },
    })
    .overrideProvider(OAuthProviderRegistry)
    .useValue(new OAuthProviderRegistry([googleAdapter, microsoftAdapter]))
    .compile();

  const app = mod.createNestApplication();
  const e2eWebPort = process.env.E2E_WEB_PORT || '4173';
  const e2eEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ALLOWED_ORIGINS:
      process.env.ALLOWED_ORIGINS ||
      `http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173,http://localhost:4174,http://127.0.0.1:4174,http://localhost:${e2eWebPort},http://127.0.0.1:${e2eWebPort}`,
  };
  configureApp(app, e2eEnv);

  const prisma = app.get(PrismaService);
  const expressApp = app.getHttpAdapter().getInstance();

  expressApp.post('/__e2e/reset', async (_req: Request, res: Response) => {
    sentMessages.length = 0;
    await prisma.expenseChatProposal.deleteMany();
    await prisma.chatMessage.deleteMany();
    await prisma.chatSession.deleteMany();
    await prisma.categoryBudget.deleteMany();
    await prisma.refreshToken.deleteMany();
    await prisma.oAuthAccount.deleteMany();
    await prisma.emailOtpCode.deleteMany();
    await prisma.passwordResetCode.deleteMany();
    await prisma.accountDeletionCode.deleteMany();
    await prisma.statementImportItem.deleteMany();
    await prisma.statementImportBatch.deleteMany();
    await prisma.transaction.deleteMany();
    await prisma.category.deleteMany();
    await prisma.bankAccount.deleteMany();
    await prisma.user.deleteMany();
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "audit_logs"');
    res.json({ ok: true });
  });

  expressApp.get('/__e2e/last-code', (req: Request, res: Response) => {
    const email = String(req.query.email ?? '').trim().toLowerCase();
    const match = [...sentMessages]
      .reverse()
      .find(msg => msg.to.trim().toLowerCase() === email);
    if (!match) {
      res.status(404).json({ message: 'No code sent for email' });
      return;
    }
    res.json(match);
  });

  const port = Number(process.env.E2E_API_PORT || 5055);
  await app.listen(port, '127.0.0.1');
  console.log(`Fincheck E2E API listening on http://127.0.0.1:${port}`);
}

void bootstrap();
