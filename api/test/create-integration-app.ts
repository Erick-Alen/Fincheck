import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { configureApp } from 'src/app.setup';
import { ExpenseIntentExtractor } from 'src/modules/transaction-chat/expense-intent';
import { SpeechTranscriber } from 'src/modules/transaction-chat/speech-transcriber';
import { PrismaService } from 'src/shared/database/prisma.service';

export async function createIntegrationApp(
  extractor: ExpenseIntentExtractor = {
    async extract() {
      throw new Error('Model inference is disabled in this test');
    },
  },
  transcriber?: SpeechTranscriber,
) {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl || new URL(databaseUrl).searchParams.get('schema') !== 'expense_chat_test') {
    throw new Error('Set TEST_DATABASE_URL to a disposable PostgreSQL database using schema expense_chat_test.');
  }

  const originalEnvironment = process.env;
  process.env = {
    ...originalEnvironment,
    DATABASE_URL: databaseUrl,
    JWT_SECRET: 'fincheck-integration-test-secret',
  };
  let app: INestApplication;
  let prisma: PrismaService;

  async function close() {
    try {
      await app?.close();
    } finally {
      try {
        await prisma?.$disconnect();
      } finally {
        process.env = originalEnvironment;
      }
    }
  }

  try {
    const { AppModule } = await import('src/app.module');
    let builder = Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ExpenseIntentExtractor).useValue(extractor);
    if (transcriber) {
      builder = builder.overrideProvider(SpeechTranscriber).useValue(transcriber);
    }
    const module = await builder.compile();
    app = module.createNestApplication();
    prisma = app.get(PrismaService);
    configureApp(app, process.env);
    await app.init();
    return { app, prisma, close };
  } catch (error) {
    await close();
    throw error;
  }
}
