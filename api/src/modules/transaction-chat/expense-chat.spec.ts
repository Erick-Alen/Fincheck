import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { AppModule } from 'src/app.module';
import { PrismaService } from 'src/shared/database/prisma.service';
import { ExpenseIntentExtractor } from './expense-intent';
import { configuredExpenseExtractor } from './expense-model.provider';
import { TransactionChatService } from './transaction-chat.service';

const messages = '/transaction-chat/messages';
const confirmation = (id: string) => `/transaction-chat/proposals/${id}/confirm`;
const timeZone = 'America/Sao_Paulo';
const example = { message: 'Gastei R$ 45,90 no almoço em 02/12/2026 na carteira, alimentação.', timeZone };
const intent = {
  kind: 'create_expense',
  name: 'Almoço',
  amountCents: 4590,
  dateText: '02/12/2026',
  accountName: 'Carteira',
  categoryName: 'Alimentação',
};

describe('Expense chat', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let userId: string;
  let otherId: string;
  let token: string;
  let otherToken: string;
  const extract = jest.fn();
  let originalEnvironment: NodeJS.ProcessEnv;

  function prepare(input = example) {
    return request(app.getHttpServer()).post(messages).set('Authorization', token).send(input);
  }

  function confirm(id: string, authorization = token) {
    return request(app.getHttpServer()).post(confirmation(id)).set('Authorization', authorization);
  }

  async function proposalId(): Promise<string> {
    const result = await prepare().expect(200);
    expect(result.body.kind).toBe('proposal');
    return result.body.proposalId;
  }

  function transactions() {
    return prisma.transaction.findMany({ where: { userId } });
  }

  beforeAll(async () => {
    const databaseUrl = process.env.TEST_DATABASE_URL;
    if (!databaseUrl || new URL(databaseUrl).searchParams.get('schema') !== 'expense_chat_test') {
      throw new Error('Set TEST_DATABASE_URL to a disposable PostgreSQL database using schema expense_chat_test.');
    }
    originalEnvironment = process.env;
    process.env = { ...process.env, DATABASE_URL: databaseUrl };
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ExpenseIntentExtractor).useValue({ extract })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe());
    await app.init();
    prisma = app.get(PrismaService);
  });

  beforeEach(async () => {
    extract.mockReset().mockResolvedValue(intent);

    async function seed() {
      const id = randomUUID();
      await prisma.user.create({
        data: {
          id, name: 'Expense test', email: `${id}@example.test`, password: 'unused',
          bankAccounts: { create: { name: 'Carteira', type: 'CASH', color: '#fff', initialBalance: 100 } },
          categories: { create: { name: 'Alimentação', icon: 'food', type: 'OUTCOME' } },
        },
      });
      return id;
    }

    [userId, otherId] = await Promise.all([seed(), seed()]);
    const jwt = app.get(JwtService);
    token = `Bearer ${jwt.sign({ sub: userId })}`;
    otherToken = `Bearer ${jwt.sign({ sub: otherId })}`;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (prisma && userId) {
      await prisma.user.deleteMany({ where: { id: { in: [userId, otherId] } } });
    }
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    if (originalEnvironment) {
      process.env = originalEnvironment;
    }
  });

  it('prepare leaves financial records unchanged', async () => {
    const result = await prepare().expect(200);
    expect(result.body).toMatchObject({
      kind: 'proposal',
      preview: { name: 'Almoço', amountCents: 4590, date: '2026-12-02', account: 'Carteira', category: 'Alimentação' },
    });
    expect(await transactions()).toHaveLength(0);
    const response = await request(app.getHttpServer()).get('/bank-accounts').set('Authorization', token).expect(200);
    expect(response.body[0].currentBalance).toBe(100);
  });

  it('confirm creates one proposed expense', async () => {
    const response = await confirm(await proposalId()).expect(200);
    const account = await prisma.bankAccount.findFirstOrThrow({ where: { userId } });
    const category = await prisma.category.findFirstOrThrow({ where: { userId } });
    expect(await transactions()).toEqual([
      expect.objectContaining({
        id: response.body.transactionId,
        userId, name: 'Almoço', bankAccountId: account.id, categoryId: category.id,
        value: 45.90, type: 'OUTCOME', date: new Date('2026-12-02T15:00:00Z'),
      }),
    ]);
    expect(response.body.action).toBe('CREATE_EXPENSE');
  });

  it('confirm rejects stale previews', async () => {
    for (const entity of ['account', 'category'] as const) {
      const id = await proposalId();
      if (entity === 'account') {
        await prisma.bankAccount.updateMany({ where: { userId }, data: { name: 'Renomeada' } });
      } else {
        await prisma.category.updateMany({ where: { userId }, data: { name: 'Renomeada' } });
      }
      await confirm(id).expect(409);
      expect(await transactions()).toHaveLength(0);
      await prisma.bankAccount.updateMany({ where: { userId }, data: { name: 'Carteira' } });
      await prisma.category.updateMany({ where: { userId }, data: { name: 'Alimentação' } });
    }

    const removedAccount = await proposalId();
    await prisma.bankAccount.deleteMany({ where: { userId } });
    await confirm(removedAccount).expect(409);
    await prisma.bankAccount.create({
      data: { userId, name: 'Carteira', type: 'CASH', color: '#fff', initialBalance: 100 },
    });

    const removedCategory = await proposalId();
    await prisma.category.deleteMany({ where: { userId } });
    await confirm(removedCategory).expect(409);
    expect(await transactions()).toHaveLength(0);
  });

  it('chat requires authentication', async () => {
    await request(app.getHttpServer()).post(messages).send(example).expect(401);
    await request(app.getHttpServer()).post(confirmation(randomUUID())).expect(401);
  });

  it('confirm hides foreign proposals', async () => {
    await confirm(await proposalId(), otherToken).expect(404);
    expect(await transactions()).toHaveLength(0);
    expect(await prisma.transaction.count({ where: { userId: otherId } })).toBe(0);
  });

  it('chat only resolves records owned by the signed in user', async () => {
    const foreignAccount = await prisma.bankAccount.findFirstOrThrow({ where: { userId: otherId } });
    const foreignCategory = await prisma.category.findFirstOrThrow({ where: { userId: otherId } });
    const ownAccount = await prisma.bankAccount.findFirstOrThrow({ where: { userId } });
    const ownCategory = await prisma.category.findFirstOrThrow({ where: { userId } });
    const baseDraft = { name: 'Almoço', amountCents: 4590, dateText: '2026-12-02' };

    const accountReply = await request(app.getHttpServer()).post(messages).set('Authorization', token)
      .send({ timeZone, draft: { ...baseDraft, bankAccountId: foreignAccount.id } }).expect(200);
    expect(accountReply.body).toMatchObject({
      kind: 'clarification', field: 'accountName', options: [{ id: ownAccount.id, name: 'Carteira' }],
    });

    const categoryReply = await request(app.getHttpServer()).post(messages).set('Authorization', token)
      .send({ timeZone, draft: { ...baseDraft, bankAccountId: ownAccount.id, categoryId: foreignCategory.id } }).expect(200);
    expect(categoryReply.body).toMatchObject({
      kind: 'clarification', field: 'categoryName', options: [{ id: ownCategory.id, name: 'Alimentação' }],
    });
    expect(await prisma.expenseChatProposal.count({ where: { userId } })).toBe(0);
  });

  it('confirm commits once and replays the receipt', async () => {
    const id = await proposalId();
    const [first, second] = await Promise.all([confirm(id).expect(200), confirm(id).expect(200)]);
    const retry = await confirm(id).expect(200);
    expect(first.body.action).toBe('CREATE_EXPENSE');
    expect(second.body).toEqual(first.body);
    expect(retry.body).toEqual(first.body);
    expect(await transactions()).toHaveLength(1);
  });

  it('confirm rejects expired proposals', async () => {
    const id = await proposalId();
    await prisma.expenseChatProposal.update({ where: { id }, data: { expiresAt: new Date(0) } });
    await confirm(id).expect(409);
    expect(await transactions()).toHaveLength(0);
  });

  it('messages applies a per user limit', async () => {
    for (let i = 0; i < 10; i += 1) {
      await prepare().expect(200);
    }
    await prepare().expect(429);
    await request(app.getHttpServer()).post(messages).set('Authorization', otherToken).send(example).expect(200);
    expect(extract).toHaveBeenCalledTimes(11);
  });

  it('confirm rolls back mutation and receipt', async () => {
    const id = await proposalId();
    await prisma.$executeRawUnsafe(
      `ALTER TABLE expense_chat_proposals ADD CONSTRAINT expense_chat_forced_failure CHECK (transaction_id IS NULL) NOT VALID`,
    );
    try {
      await confirm(id).expect(500);
      expect(await transactions()).toHaveLength(0);
      const proposal = await prisma.expenseChatProposal.findUniqueOrThrow({ where: { id } });
      expect(proposal.transactionId).toBeNull();
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE expense_chat_proposals DROP CONSTRAINT expense_chat_forced_failure');
    }
    await confirm(id).expect(200);
  });

  function provider(kind: 'gemini' | 'ollama', localUrl = 'http://127.0.0.1:11434') {
    process.env.EXPENSE_CHAT_LLM_PROVIDER = kind;
    process.env.EXPENSE_CHAT_LLM_MODEL = 'test-model';
    process.env.EXPENSE_CHAT_OLLAMA_URL = localUrl;
    process.env.EXPENSE_CHAT_GEMINI_API_KEY = 'test-key';
    const adapter = configuredExpenseExtractor();
    extract.mockImplementation(input => adapter.extract(input));
  }

  it('messages routes local inference to its configured endpoint', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(Response.json({ message: { content: JSON.stringify(intent) } }));
    provider('ollama', 'http://127.0.0.1:51434');
    await prepare().expect(200);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(['http://127.0.0.1:51434/api/chat']);
    expect(new Headers(fetchMock.mock.calls[0][1].headers).has('x-goog-api-key')).toBe(false);
  });

  it('chat contract is shared across provider adapters', async () => {
    const missingAmount = { ...intent, amountCents: null };
    const unsupported = { ...intent, kind: 'unsupported' };
    const fetchMock = jest.spyOn(global, 'fetch')
      .mockImplementation(async (url, options) => {
        const body = JSON.parse(String(options.body));
        const local = String(url).includes('127.0.0.1');
        const message = local ? body.messages[1].content : body.contents[0].parts[0].text;
        const output = message === 'Almoço' ? missingAmount : message === 'Edite a despesa' ? unsupported : intent;
        const text = JSON.stringify(output);
        return local
          ? Response.json({ message: { content: text } })
          : Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
      });
    for (const kind of ['ollama', 'gemini'] as const) {
      provider(kind);
      const proposal = await prepare().expect(200);
      expect(proposal.body).toEqual({
        kind: 'proposal',
        proposalId: expect.any(String),
        preview: {
          name: 'Almoço', amountCents: 4590, date: '2026-12-02', account: 'Carteira', category: 'Alimentação',
        },
      });
      const receipt = await confirm(proposal.body.proposalId).expect(200);
      expect(receipt.body).toEqual({ action: 'CREATE_EXPENSE', transactionId: expect.any(String) });

      const clarification = await prepare({ message: 'Almoço', timeZone }).expect(200);
      expect(clarification.body).toEqual({
        kind: 'clarification',
        draft: { name: 'Almoço', dateText: '02/12/2026', accountName: 'Carteira', categoryName: 'Alimentação' },
        field: 'amountCents',
        message: 'Qual foi o valor em reais?',
      });

      const rejected = await prepare({ message: 'Edite a despesa', timeZone }).expect(200);
      expect(rejected.body).toEqual({ kind: 'unsupported', message: 'Posso registrar uma despesa por vez.' });
    }
    const hostedCalls = fetchMock.mock.calls.slice(3);
    expect(hostedCalls).toHaveLength(3);
    for (const [url, options] of hostedCalls) {
      expect(String(url)).toBe('https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent');
      expect(new Headers(options.headers).get('x-goog-api-key')).toBe('test-key');
    }
  });

  it('messages does not fall back to hosted inference', async () => {
    const fetchMock = jest.spyOn(global, 'fetch')
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'));
    provider('ollama');
    await prepare().expect(503);
    await prepare().expect(503);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      'http://127.0.0.1:11434/api/chat',
      'http://127.0.0.1:11434/api/chat',
    ]);
    expect(await transactions()).toHaveLength(0);
  });

  it('messages rejects an invalid payload', async () => {
    await request(app.getHttpServer()).post(messages).set('Authorization', token).send({ timeZone }).expect(400);
    await request(app.getHttpServer()).post(messages).set('Authorization', token).send({ ...example, timeZone: 'not-a-zone' }).expect(400);
    expect(extract).not.toHaveBeenCalled();
  });

  it('confirm rejects a malformed proposal id', async () => {
    await confirm('not-a-uuid').expect(400);
  });

  it('confirm returns not found for an unknown proposal', async () => {
    await confirm(randomUUID()).expect(404);
  });

  it('proposal cleanup retains only current records', async () => {
    const [expired, current, oldReceipt, currentReceipt] = await Promise.all([
      proposalId(), proposalId(), proposalId(), proposalId(),
    ]);
    await Promise.all([confirm(oldReceipt).expect(200), confirm(currentReceipt).expect(200)]);
    await prisma.expenseChatProposal.update({ where: { id: expired }, data: { expiresAt: new Date(0) } });
    await prisma.expenseChatProposal.update({ where: { id: oldReceipt }, data: { receiptExpiresAt: new Date(0) } });

    const service = app.get(TransactionChatService);
    service.onModuleDestroy();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const cleanup = jest.spyOn(service, 'removeExpired');
      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(cleanup).toHaveBeenCalledTimes(1);
      await cleanup.mock.results[0].value;
    } finally {
      service.onModuleDestroy();
      jest.useRealTimers();
    }
    const retained = await prisma.expenseChatProposal.findMany({ where: { userId }, select: { id: true } });
    expect(retained.map(proposal => proposal.id).sort()).toEqual([current, currentReceipt].sort());
  });
});
