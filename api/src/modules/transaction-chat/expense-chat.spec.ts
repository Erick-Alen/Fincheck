import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from 'src/shared/database/prisma.service';
import { makeWebmClip } from '../../../test/audio-fixtures';
import { createIntegrationApp } from '../../../test/create-integration-app';
import { configuredExpenseExtractor } from './expense-model.provider';
import { SpeechTranscriber } from './speech-transcriber';
import { TransactionChatService } from './transaction-chat.service';

const messages = '/transaction-chat/messages';
const confirmation = (id: string) => `/transaction-chat/proposals/${id}/confirm`;
const timeZone = 'America/Sao_Paulo';
const example = { message: 'Gastei R$ 45,90 no almoço em 02/12/2026 na carteira, alimentação.', timeZone };
const intent = {
  scope: 'single', kind: 'create_expense',
  name: 'Almoço',
  amountCents: 4590,
  dateText: '02/12/2026',
  accountName: 'Carteira',
  categoryName: 'Alimentação',
};
const deleteIntent = { ...intent, scope: 'single', kind: 'delete_expense', name: 'almoço', dateText: '2026-12-02' };
const deleteExample = { message: 'Apaga o almoço de R$ 45,90 de 2 de dezembro de 2026 na Carteira.', timeZone };

describe('Expense chat', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let userId: string;
  let otherId: string;
  let token: string;
  let otherToken: string;
  const extract = vi.fn();
  const transcribe = vi.fn<SpeechTranscriber['transcribe']>();
  let close: () => Promise<void>;

  function prepare(input: object = example) {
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

  async function seedTransaction(ownerId = userId, type: 'INCOME' | 'OUTCOME' = 'OUTCOME', date = '2026-12-03T01:00:00Z') {
    const [account, category] = await Promise.all([
      prisma.bankAccount.findFirstOrThrow({ where: { userId: ownerId } }),
      prisma.category.findFirstOrThrow({ where: { userId: ownerId } }),
    ]);
    return prisma.transaction.create({ data: {
      userId: ownerId, type, date, name: 'Almoço com colegas', value: 45.9,
      bankAccountId: account.id, categoryId: type === 'OUTCOME' ? category.id : null,
    } });
  }

  function selectForDeletion(deleteExpenseId: string) {
    return request(app.getHttpServer()).post(messages).set('Authorization', token).send({ timeZone, deleteExpenseId });
  }

  function say(kind: string, fields: object = {}, authorization = token, zone = timeZone) {
    extract.mockResolvedValueOnce({ scope: 'single', kind, ...fields });
    const amount = 'amountCents' in fields && typeof fields.amountCents === 'number' ? ` R$ ${(fields.amountCents / 100).toFixed(2)}` : '';
    const account = 'accountName' in fields && typeof fields.accountName === 'string' ? ` na conta ${fields.accountName}` : '';
    const opening = 'openingCents' in fields && typeof fields.openingCents === 'number' ? ` saldo inicial R$ ${(fields.openingCents / 100).toFixed(2)}` : '';
    const type = 'accountType' in fields ? ` type ${fields.accountType}` : '';
    return request(app.getHttpServer()).post(messages).set('Authorization', authorization)
      .send({ timeZone: zone, message: kind + amount + account + opening + type + ' ' + JSON.stringify(fields) });
  }

  beforeAll(async () => {
    ({ app, prisma, close } = await createIntegrationApp({ extract }, { enabled: true, providerName: 'test', transcribe }));
  });

  beforeEach(async () => {
    extract.mockReset().mockResolvedValue(intent);
    transcribe.mockReset().mockResolvedValue('Gastei 45 reais e 90 centavos no almoço em 02/12/2026 na carteira, alimentação.');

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
    vi.restoreAllMocks();
    if (prisma && userId) {
      await prisma.user.deleteMany({ where: { id: { in: [userId, otherId] } } });
    }
  });

  afterAll(async () => {
    await close?.();
  });

  it('prepare leaves financial records unchanged', async () => {
    const result = await prepare().expect(200);
    expect(result.body).toMatchObject({
      kind: 'proposal',
      preview: { name: 'Almoço', amountCents: 4590, date: '2026-12-02', account: 'Carteira', category: 'Food' },
    });
    expect(await transactions()).toHaveLength(0);
    const response = await request(app.getHttpServer()).get('/bank-accounts').set('Authorization', token).expect(200);
    expect(response.body[0].currentBalance).toBe(100);
  });

  it('asks for a description when the model repeats the account name', async () => {
    extract.mockResolvedValueOnce({ ...intent, name: 'Carteira', amountCents: 3000, scope: 'single', kind: 'create_expense' });
    const result = await prepare({ message: 'Paguei R$ 30 hoje na Carteira.', timeZone }).expect(200);
    expect(result.body).toMatchObject({ kind: 'clarification', field: 'name' });
    expect(result.body.draft.name).toBeUndefined();
    expect(await transactions()).toHaveLength(0);
    extract.mockResolvedValueOnce({ scope: 'single', kind: 'create_expense', name: 'Carteira' });
    const explicit = await request(app.getHttpServer()).post(messages).set('Authorization', token)
      .send({ message: 'Carteira', timeZone, draft: result.body.draft, missingField: 'name' }).expect(200);
    expect(explicit.body).toMatchObject({ kind: 'proposal', preview: { name: 'Carteira' } });
  });

  it('does not prepare a financial fragment when the request scope is multiple', async () => {
    extract.mockResolvedValueOnce({ ...intent, scope: 'multiple' });
    const result = await prepare({ message: 'Registre almoço e jantar.', timeZone }).expect(200);
    expect(result.body.kind).toBe('unsupported');
    expect(await prisma.expenseChatProposal.count({ where: { userId } })).toBe(0);
    expect(await transactions()).toHaveLength(0);
  });

  it('clarifies a category-only description across the Portuguese and English category aliases', async () => {
    extract.mockResolvedValueOnce({ ...intent, name: 'alimentação', categoryName: 'Food', amountCents: 3000 });
    const result = await prepare({ message: 'Paguei R$ 30 hoje na Carteira, alimentação.', timeZone }).expect(200);
    expect(result.body).toMatchObject({ kind: 'clarification', field: 'name' });
  });

  it('accepts groceries as an explicitly stated purchase purpose', async () => {
    await prisma.category.create({ data: { userId, name: 'Groceries', icon: 'grocery', type: 'OUTCOME' } });
    extract.mockResolvedValueOnce({ ...intent, name: 'mercado', categoryName: 'Groceries', amountCents: 3000 });
    const result = await prepare({ message: 'Gastei R$ 30,00 no mercado hoje na Carteira.', timeZone }).expect(200);
    expect(result.body).toMatchObject({ kind: 'proposal', preview: { name: 'mercado', amountCents: 3000, category: 'Groceries' } });
  });

  it('asks for an amount instead of accepting a value invented by the model', async () => {
    extract.mockResolvedValueOnce({ ...intent, amountCents: 3000 });
    const result = await prepare({ message: 'Paguei o almoço hoje na Carteira, alimentação.', timeZone }).expect(200);
    expect(result.body).toMatchObject({ kind: 'clarification', field: 'amountCents' });
    expect(result.body.draft.amountCents).toBeUndefined();
    expect(await transactions()).toHaveLength(0);
  });

  it('asks which account to use when the model guesses an account absent from the message', async () => {
    await prisma.bankAccount.create({ data: { userId, name: 'Reserva', type: 'CASH', color: '#fff', initialBalance: 0 } });
    const result = await prepare({ message: 'Gastei R$ 45,90 no almoço hoje, alimentação.', timeZone }).expect(200);
    expect(result.body).toMatchObject({ kind: 'clarification', field: 'accountName' });
    expect(result.body.options).toHaveLength(2);
    expect(await transactions()).toHaveLength(0);
  });

  it('renames an account without applying invented type, color, or opening balance changes', async () => {
    extract.mockResolvedValueOnce({ scope: 'single', kind: 'update_account', accountName: 'Carteira', name: 'Reserva',
      accountType: 'CHECKING', color: '#ffffff', openingCents: 0 });
    const result = await prepare({ message: 'Renomeie a conta Carteira para Reserva.', timeZone }).expect(200);
    await confirm(result.body.proposalId).expect(200);
    expect(await prisma.bankAccount.findFirstOrThrow({ where: { userId } })).toMatchObject({ name: 'Reserva', type: 'CASH', color: '#fff', initialBalance: 100 });
  });

  it('accepts an explicit zero opening balance', async () => {
    extract.mockResolvedValueOnce({ scope: 'single', kind: 'update_account', accountName: 'Carteira', openingCents: 0 });
    const result = await prepare({ message: 'Altere o saldo inicial da Carteira para R$ 0.', timeZone }).expect(200);
    await confirm(result.body.proposalId).expect(200);
    expect(await prisma.bankAccount.findFirstOrThrow({ where: { userId } })).toMatchObject({ initialBalance: 0 });
  });

  it('corrects a pending draft without looking up or updating a saved transaction', async () => {
    extract.mockResolvedValueOnce({ scope: 'single', kind: 'update_transaction', targetName: 'Almoço', amountCents: 5000 });
    const result = await request(app.getHttpServer()).post(messages).set('Authorization', token)
      .send({ correction: true, message: 'Na verdade foram R$ 50', timeZone,
        draft: { name: 'Almoço', amountCents: 4590, dateText: '2026-12-05', accountName: 'Carteira', categoryName: 'Alimentação' } }).expect(200);
    expect(result.body).toMatchObject({ kind: 'proposal', action: 'CREATE_EXPENSE', preview: { name: 'Almoço', amountCents: 5000 } });
    expect(await transactions()).toHaveLength(0);
  });

  it('fills only the requested clarification field without replacing previously resolved details', async () => {
    extract.mockResolvedValueOnce({ scope: 'single', kind: 'create_expense', name: 'Jantar', amountCents: 5000,
      dateText: '2026-12-05', accountName: 'Reserva', categoryName: 'Other' });
    const result = await request(app.getHttpServer()).post(messages).set('Authorization', token)
      .send({ message: 'R$ 50', timeZone, missingField: 'amountCents',
        draft: { name: 'Almoço', dateText: '2024-02-29', accountName: 'Carteira', categoryName: 'Alimentação' } }).expect(200);
    expect(result.body).toMatchObject({ kind: 'proposal', preview: {
      name: 'Almoço', amountCents: 5000, date: '2024-02-29', account: 'Carteira', category: 'Food',
    } });
    expect(await transactions()).toHaveLength(0);
  });

  it('retains an incomplete income when the user supplies its missing amount', async () => {
    extract.mockResolvedValueOnce({ ...intent, name: 'Freelance', amountCents: null,
      categoryName: null, scope: 'single', kind: 'create_income' });
    const first = await prepare({ message: 'Recebi por Freelance hoje na Carteira.', timeZone }).expect(200);
    expect(first.body).toMatchObject({ kind: 'clarification', field: 'amountCents', draft: { kind: 'create_income' } });
    extract.mockResolvedValueOnce({ amountCents: 8835, scope: 'single', kind: 'create_income' });
    const answered = await request(app.getHttpServer()).post(messages).set('Authorization', token)
      .send({ message: 'R$ 88,35', timeZone, draft: first.body.draft, missingField: first.body.field }).expect(200);
    expect(answered.body).toMatchObject({ kind: 'action_proposal', action: 'CREATE_INCOME' });
    expect(await transactions()).toHaveLength(0);
    await confirm(answered.body.proposalId).expect(200);
    expect(await transactions()).toEqual([expect.objectContaining({ name: 'Freelance', value: 88.35, type: 'INCOME' })]);
  });

  it('does not carry an expense amount into a new income request', async () => {
    extract.mockResolvedValueOnce({ scope: 'single', kind: 'create_income', name: 'Freelance' });
    const result = await request(app.getHttpServer()).post(messages).set('Authorization', token)
      .send({ timeZone, message: 'Recebi por Freelance', missingField: 'dateText',
        draft: { name: 'Almoço', amountCents: 4590, accountName: 'Carteira' } }).expect(200);
    expect(result.body).toMatchObject({ kind: 'clarification', field: 'amountCents', draft: { name: 'Freelance' } });
    expect(result.body.draft.amountCents).toBeUndefined();
  });

  it.each(['CHECKING', 'CASH', 'INVESTMENT'])('creates a %s account only after confirmation', async accountType => {
    const preview = await say('create_account', { name: 'Savings', accountType, openingCents: -1450, color: '#1938ac' }).expect(200);
    expect(preview.body).toMatchObject({
      kind: 'action_proposal', action: 'CREATE_ACCOUNT',
      fields: expect.arrayContaining([{ label: 'Opening balance', detail: expect.stringMatching(/14,50/) }]),
    });
    expect(await prisma.bankAccount.count({ where: { userId } })).toBe(1);
    const id = preview.body.proposalId;
    await confirm(id, otherToken).expect(404);
    const [first, second] = await Promise.all([confirm(id).expect(200), confirm(id).expect(200)]);
    expect(second.body).toEqual(first.body);
    expect(await prisma.bankAccount.findMany({ where: { userId, name: 'Savings' } })).toEqual([
      expect.objectContaining({ id: first.body.bankAccountId, type: accountType, initialBalance: -14.5, color: '#1938ac' }),
    ]);
  });

  it('asks for account type when create_account omits it and preserves spoken opening balance', async () => {
    extract.mockResolvedValueOnce({
      scope: 'single',
      kind: 'create_account',
      name: 'PicPay',
      openingCents: 1600000,
      color: '#00FF00',
    });
    const res = await prepare({
      timeZone,
      message: 'Crie uma conta chamada PicPay com um valor inicial de 16 mil reais. Eu quero a cor verde.',
    }).expect(200);

    expect(res.body).toMatchObject({
      kind: 'action_options',
      message: 'Which account type should I use?',
    });
    expect(res.body.options).toHaveLength(3);
    expect(res.body.options.map((o: { fields: { detail: string }[] }) => o.fields[1].detail)).toEqual([
      'Checking account',
      'Investment',
      'Cash',
    ]);
    expect(res.body.options[0].fields).toEqual([
      { label: 'Account', detail: 'PicPay' },
      { label: 'Type', detail: 'Checking account' },
      { label: 'Opening balance', detail: 'R$\u00a016.000,00' },
      { label: 'Color', detail: '#40C057' },
    ]);

    extract.mockResolvedValueOnce({
      scope: 'single',
      kind: 'create_account',
      name: 'Mercado Pago',
      accountName: 'Mercado Pago',
      amountCents: 605546,
      openingCents: 605546,
      accountType: 'CASH',
      color: 'FFFF00',
    });
    const dictated = await prepare({
      timeZone,
      message: 'Criei uma conta nova pra mim chamada Mercado Pago com a cor amarela com saldo inicial de seis mil e quinhentos e cinco reais e quarenta e seis centavos.',
    }).expect(200);
    expect(dictated.body).toMatchObject({
      kind: 'action_options',
      message: 'Which account type should I use?',
    });
    expect(dictated.body.options[2].fields).toEqual([
      { label: 'Account', detail: 'Mercado Pago' },
      { label: 'Type', detail: 'Cash' },
      { label: 'Opening balance', detail: 'R$\u00a06.505,46' },
      { label: 'Color', detail: '#FAB005' },
    ]);

    extract.mockResolvedValueOnce({
      scope: 'single', kind: 'create_account', name: 'Nubank roxa', accountName: 'Nubank roxa', color: '#800080',
    });
    const spokenZero = await prepare({
      timeZone,
      message: 'Crie uma conta corrente chamada Nubank roxa com saldo inicial de zero reais.',
    }).expect(200);
    expect(spokenZero.body).toMatchObject({
      kind: 'action_proposal',
      action: 'CREATE_ACCOUNT',
      fields: [
        { label: 'Account', detail: 'Nubank' },
        { label: 'Type', detail: 'Checking account' },
        { label: 'Opening balance', detail: 'R$\u00a00,00' },
        { label: 'Color', detail: '#7950F2' },
      ],
    });

    extract.mockResolvedValueOnce({
      scope: 'single', kind: 'create_account', name: 'PicPay', accountType: 'CHECKING', color: '#00FF00',
    });
    const missingBalance = await prepare({
      timeZone, message: 'Crie uma conta corrente chamada PicPay na cor verde.',
    }).expect(200);
    expect(missingBalance.body).toMatchObject({
      kind: 'notice',
      message: 'Include the opening balance for the new account (for example, R$ 0,00).',
    });

    extract.mockResolvedValueOnce({
      scope: 'single', kind: 'create_account', name: 'PicPay', accountType: 'CHECKING', openingCents: 0,
    });
    const missingColor = await prepare({
      timeZone, message: 'Crie uma conta corrente chamada PicPay com saldo inicial R$ 0.',
    }).expect(200);
    expect(missingColor.body).toMatchObject({
      kind: 'notice',
      message: 'Include a color for the new account (for example, green or #12B886).',
    });

    const canceled = await prepare({ timeZone, message: 'cancelar' }).expect(200);
    expect(canceled.body).toEqual({ kind: 'notice', message: 'Canceled.' });
  });

  it.each([
    ['Saldo inicial de 7 mil reais.', 7000],
    ['7000', 7000],
    ['0', 0],
    ['-15,50', -15.5],
  ])(
    'keeps standalone account details across replies and confirms before writing (%s)', async (balance, initialBalance) => {
      extract.mockResolvedValueOnce({ scope: 'single', kind: 'create_account' });
      let response = await prepare({ timeZone, message: 'Crie uma conta.' }).expect(200);
      for (const [message, prompt] of [
        ['Mercado Pago', /name/],
        [balance, /opening balance/],
        ['azul claro', /color/],
        ['corrente', /account type/],
      ] as const) {
        expect(response.body.message).toMatch(prompt);
        expect(response.body.pendingAccountStep).toMatchObject({ kind: 'create_account' });
        expect(response.body.stepProgress).toBeUndefined();
        response = await prepare({ timeZone, message, queuedStep: response.body.pendingAccountStep }).expect(200);
      }
      expect(response.body).toMatchObject({ kind: 'action_proposal', action: 'CREATE_ACCOUNT' });
      expect(extract).toHaveBeenCalledTimes(1);
      expect(await prisma.bankAccount.count({ where: { userId, name: 'Mercado Pago' } })).toBe(0);
      await confirm(response.body.proposalId).expect(200);
      expect(await prisma.bankAccount.findFirst({ where: { userId, name: 'Mercado Pago' } })).toMatchObject({
        initialBalance, color: '#228BE6', type: 'CHECKING',
      });
    },
  );

  it('updates an account and rechecks linked transactions before cascading deletion', async () => {
    const preview = await say('update_account', { accountName: 'Carteira', name: 'Rainy Day', accountType: 'INVESTMENT', openingCents: 12345 }).expect(200);
    expect(preview.body).toMatchObject({ kind: 'action_proposal', action: 'UPDATE_ACCOUNT' });
    const receipt = await confirm(preview.body.proposalId).expect(200);
    const id = receipt.body.bankAccountId;
    expect(await prisma.bankAccount.findUnique({ where: { id } })).toMatchObject({
      name: 'Rainy Day', initialBalance: 123.45, type: 'INVESTMENT',
    });
    const stale = await say('delete_account', { name: 'Rainy Day' }).expect(200);
    await seedTransaction();
    await confirm(stale.body.proposalId).expect(409);
    expect(await transactions()).toHaveLength(1);

    const fresh = await say('delete_account', { accountName: 'Rainy Day' }).expect(200);
    expect(fresh.body.fields).toContainEqual({ label: 'Linked transactions', detail: '1' });
    await confirm(fresh.body.proposalId, otherToken).expect(404);
    expect(await transactions()).toHaveLength(1);
    await confirm(fresh.body.proposalId).expect(200);
    await confirm(fresh.body.proposalId).expect(200);
    expect(await prisma.bankAccount.findUnique({ where: { id } })).toBeNull();
    expect(await transactions()).toHaveLength(0);
    expect(await prisma.bankAccount.count({ where: { userId: otherId } })).toBe(1);
  });

  it('records income on a leap day, moves it to a different month and account, then deletes it by type', async () => {
    const [wallet, salary] = await Promise.all([
      prisma.bankAccount.create({ data: { userId, name: 'Payroll', type: 'CHECKING', initialBalance: 0, color: '#112233' } }),
      prisma.category.create({ data: { userId, name: 'Salary', icon: 'salary', type: 'INCOME' } }),
    ]);
    const preview = await say('create_income', {
      name: 'Payday', amountCents: 9831, dateText: '2024-02-29', accountName: 'Payroll', categoryName: 'Salário',
    }).expect(200);
    expect(preview.body).toMatchObject({ kind: 'action_proposal', action: 'CREATE_INCOME' });
    expect(await transactions()).toHaveLength(0);
    const recorded = await confirm(preview.body.proposalId).expect(200);
    const id = recorded.body.transactionId;
    expect(await transactions()).toEqual([expect.objectContaining({
      date: new Date('2024-02-29T15:00:00Z'), bankAccountId: wallet.id, categoryId: salary.id, value: 98.31, type: 'INCOME',
    })]);
    const february = await say('list_transactions', { dateText: '2024-02', transactionType: 'INCOME', accountName: 'Payroll' }).expect(200);
    expect(february.body.rows).toEqual([expect.objectContaining({ label: 'Payday' })]);

    const change = await say('update_transaction', {
      targetName: 'Payday', targetDate: '2024-02-29', transactionType: 'INCOME',
      name: 'Consulting', amountCents: 10025, dateText: '2024-03-01', accountName: 'Carteira',
    }).expect(200);
    expect(change.body).toMatchObject({ kind: 'action_proposal', action: 'UPDATE_TRANSACTION' });
    await confirm(change.body.proposalId).expect(200);
    expect(await transactions()).toEqual([expect.objectContaining({
      id, date: new Date('2024-03-01T15:00:00Z'), name: 'Consulting', value: 100.25,
      bankAccountId: expect.not.stringMatching(wallet.id),
    })]);
    const balance = await say('get_balance', { accountName: 'Carteira' }).expect(200);
    expect(balance.body.message).toMatch(/200,25/);
    const deletion = await say('delete_income', { name: 'Consulting', dateText: '2024-03-01' }).expect(200);
    expect(deletion.body).toMatchObject({ action: 'DELETE_INCOME' });
    const removed = await confirm(deletion.body.proposalId).expect(200);
    expect(removed.body).toEqual({ action: 'DELETE_INCOME', transactionId: id });
    expect(await transactions()).toHaveLength(0);
  });

  it('includes the correct local day, filters by account and type, and isolates a second signed-in session', async () => {
    const onDec31 = await seedTransaction(userId, 'OUTCOME', '2027-01-01T01:30:00Z');
    const onJan1 = await seedTransaction(userId, 'OUTCOME', '2027-01-01T03:30:00Z');
    await seedTransaction(otherId, 'OUTCOME', '2027-01-01T01:30:00Z');
    await seedTransaction(userId, 'INCOME', '2027-01-01T01:30:00Z');
    const savings = await prisma.bankAccount.create({ data: { userId, name: 'Savings', type: 'CASH', initialBalance: 200, color: '#ababab' } });
    await prisma.transaction.update({ where: { id: onJan1.id }, data: { bankAccountId: savings.id, name: 'January savings' } });
    const filters = { dateText: '2026-12', transactionType: 'OUTCOME', accountName: 'Carteira', categoryName: 'Food' };
    const month = await say('list_transactions', filters).expect(200);
    expect(month.body.message).toMatch(/Expenses.*45,90/);
    expect(month.body.rows).toEqual([{ label: onDec31.name, detail: expect.stringMatching(/2026-12-31.*Carteira/) }]);
    const dashboard = await request(app.getHttpServer()).get('/transactions').set('Authorization', token)
      .query({ month: 11, year: 2026, type: 'OUTCOME', timeZone }).expect(200);
    expect(dashboard.body).toEqual([expect.objectContaining({ id: onDec31.id })]);
    const january = await say('list_transactions', { dateText: '2027-01-01', accountName: 'Savings' }).expect(200);
    expect(january.body.rows).toEqual([expect.objectContaining({ label: 'January savings' })]);
    const income = await say('list_transactions', { dateText: '2026-12-31', transactionType: 'INCOME' }).expect(200);
    expect(income.body.message).toMatch(/Income.*45,90/);
    const range = await say('list_transactions', { dateText: '2026-12-31', endDate: '2027-01-01', transactionType: 'OUTCOME' }).expect(200);
    expect(range.body.rows).toHaveLength(2);
    const utc = await say('list_transactions', filters, token, 'UTC').expect(200);
    expect(utc.body.rows).toEqual([]);
    const secondSession = await say('list_accounts', {}, otherToken).expect(200);
    expect(secondSession.body.rows.map(row => row.label)).toEqual(['Carteira']);
    const firstSession = await say('list_accounts').expect(200);
    expect(firstSession.body.rows.map(row => row.label)).toEqual(['Carteira', 'Savings']);
    const foreignMonth = await say('list_transactions', { dateText: '2027-01', accountName: 'Savings' }, otherToken).expect(200);
    expect(foreignMonth.body.rows).toEqual([]);
    const categories = await say('list_categories', { transactionType: 'OUTCOME' }).expect(200);
    expect(categories.body.rows).toEqual([{ label: 'Food', detail: 'Expense' }]);
    const profile = await say('view_profile', {}, otherToken).expect(200);
    const otherUser = await prisma.user.findUniqueOrThrow({ where: { id: otherId } });
    expect(profile.body.rows).toEqual([{ label: otherUser.name, detail: otherUser.email }]);
  });

  it.each(['show_amounts', 'hide_amounts', 'open_filters', 'sign_out', 'sign_in', 'register'])(
    'returns an explicit dashboard control for %s', async kind => {
      const response = await say(kind).expect(200);
      expect(response.body).toMatchObject({ kind: 'ui_action', action: kind });
      expect(await prisma.expenseChatProposal.count({ where: { userId } })).toBe(0);
    },
  );

  it('offers a choice for duplicate edit targets and changes only the chosen expense', async () => {
    const [first, second] = await Promise.all([seedTransaction(), seedTransaction()]);
    const preview = await say('update_transaction', {
      targetName: 'Almoço', transactionType: 'OUTCOME', name: 'Team lunch', amountCents: 6080, dateText: '2026-11-28',
    }).expect(200);
    expect(preview.body).toMatchObject({ kind: 'action_options', options: [expect.anything(), expect.anything()] });
    expect(await transactions()).toEqual(expect.arrayContaining([first, second]));
    const receipt = await confirm(preview.body.options[0].proposalId).expect(200);
    const updated = await transactions();
    expect(updated).toContainEqual(expect.objectContaining({
      id: receipt.body.transactionId, name: 'Team lunch', value: 60.8, date: new Date('2026-11-28T15:00:00Z'),
    }));
    expect(updated).toContainEqual(receipt.body.transactionId === first.id ? second : first);
  });

  it('previews a matching local-day expense and restores its balance once on concurrent confirmation', async () => {
    const [expense, later, income, foreign] = await Promise.all([
      seedTransaction(), seedTransaction(userId, 'OUTCOME', '2026-12-03T13:00:00Z'),
      seedTransaction(userId, 'INCOME'), seedTransaction(otherId),
    ]);
    extract.mockResolvedValueOnce(deleteIntent);
    const preview = await prepare(deleteExample).expect(200);
    expect(preview.body).toMatchObject({
      kind: 'proposal', action: 'DELETE_EXPENSE',
      preview: { name: expense.name, amountCents: 4590, date: '2026-12-02', account: 'Carteira', category: 'Food' },
    });
    expect(await transactions()).toHaveLength(3);
    const getBalance = () => request(app.getHttpServer()).get('/bank-accounts').set('Authorization', token).expect(200);
    expect((await getBalance()).body[0].currentBalance).toBeCloseTo(54.1);
    await confirm(preview.body.proposalId, otherToken).expect(404);

    const id = preview.body.proposalId;
    const results = await Promise.all([confirm(id).expect(200), confirm(id).expect(200)]);
    for (const response of results) {
      expect(response.body).toEqual({ action: 'DELETE_EXPENSE', transactionId: expense.id });
    }
    expect((await transactions()).map(transaction => transaction.id)).toEqual(expect.arrayContaining([later.id, income.id]));
    expect(await transactions()).toHaveLength(2);
    expect(await prisma.transaction.findUnique({ where: { id: foreign.id } })).not.toBeNull();
    expect((await getBalance()).body[0].currentBalance).toBeCloseTo(100);
  });

  it('asks the user to choose among matching expenses and prepares that choice without inference', async () => {
    const [first, second] = await Promise.all([seedTransaction(), seedTransaction()]);
    extract.mockResolvedValueOnce(deleteIntent);
    const choice = await prepare(deleteExample).expect(200);
    expect(choice.body).toMatchObject({
      kind: 'expense_selection',
      options: expect.arrayContaining([
        expect.objectContaining({ id: first.id, date: '2026-12-02', amountCents: 4590 }),
        expect.objectContaining({ id: second.id, date: '2026-12-02', amountCents: 4590 }),
      ]),
    });
    expect(choice.body).not.toHaveProperty('proposalId');
    const selected = await selectForDeletion(second.id).expect(200);
    expect(selected.body).toMatchObject({ kind: 'proposal', action: 'DELETE_EXPENSE' });
    expect(extract).toHaveBeenCalledTimes(1);
    expect(await transactions()).toHaveLength(2);
    await confirm(selected.body.proposalId).expect(200);
    expect(await transactions()).toEqual([expect.objectContaining({ id: first.id })]);
  });

  it('shows the searched amount when the saved expense has a different amount', async () => {
    const expense = await seedTransaction();
    await prisma.transaction.update({ where: { id: expense.id }, data: { value: 40 } });
    extract.mockResolvedValueOnce(deleteIntent);

    const response = await prepare(deleteExample).expect(200);
    expect(response.body).toMatchObject({
      kind: 'notice',
      message: expect.stringMatching(/almoço.*R\$\s*45,90.*2026-12-02/),
    });
    expect(response.body).not.toHaveProperty('proposalId');
    expect(await transactions()).toEqual([expect.objectContaining({ id: expense.id, value: 40 })]);
  });

  it('does not prepare a deletion for a missing expense, income, or another user’s expense', async () => {
    const [foreign, income] = await Promise.all([seedTransaction(otherId), seedTransaction(userId, 'INCOME')]);
    extract.mockResolvedValueOnce(deleteIntent);
    expect((await prepare(deleteExample).expect(200)).body.kind).toBe('notice');
    for (const id of [foreign.id, income.id]) {
      expect((await selectForDeletion(id).expect(200)).body.kind).toBe('notice');
    }
    expect(await transactions()).toEqual([expect.objectContaining({ id: income.id })]);
  });

  it('rejects expired, changed, and manually removed deletion targets', async () => {
    const expense = await seedTransaction();
    const expired = await selectForDeletion(expense.id).expect(200);
    const stale = await selectForDeletion(expense.id).expect(200);
    await prisma.expenseChatProposal.update({ where: { id: expired.body.proposalId }, data: { expiresAt: new Date(0) } });
    await confirm(expired.body.proposalId).expect(409);
    await prisma.transaction.update({ where: { id: expense.id }, data: { value: 49 } });
    await confirm(stale.body.proposalId).expect(409);
    expect(await transactions()).toEqual([expect.objectContaining({ id: expense.id, value: 49 })]);

    const removed = await selectForDeletion(expense.id).expect(200);
    await request(app.getHttpServer()).delete(`/transactions/${expense.id}`).set('Authorization', token).expect(204);
    await confirm(removed.body.proposalId).expect(409);
  });

  it('offers to create the first account and resumes the same expense with the new account', async () => {
    await prisma.bankAccount.deleteMany({ where: { userId } });
    extract.mockResolvedValueOnce({ ...intent, name: 'Lunch', accountName: null, categoryName: 'Food' });
    const initial = await prepare({ ...example, message: 'I spent R$45.90 on lunch on December 2, 2026.' }).expect(200);
    expect(initial.body).toMatchObject({
      kind: 'clarification', field: 'accountName', options: [], action: 'create_account',
      draft: { name: 'Lunch', amountCents: 4590, dateText: '2026-12-02', categoryName: 'Food' },
    });

    const account = await request(app.getHttpServer()).post('/bank-accounts').set('Authorization', token)
      .send({ name: 'Wallet', initialBalance: 0, type: 'CHECKING', color: '#12B886' }).expect(201);
    const resumed = await request(app.getHttpServer()).post(messages).set('Authorization', token)
      .send({ timeZone, draft: { ...initial.body.draft, bankAccountId: account.body.id } }).expect(200);
    expect(resumed.body).toMatchObject({
      kind: 'proposal',
      preview: { name: 'Lunch', amountCents: 4590, date: '2026-12-02', account: 'Wallet', category: 'Food' },
    });
    expect(extract).toHaveBeenCalledTimes(1);
    expect(await transactions()).toHaveLength(0);
    await confirm(resumed.body.proposalId).expect(200);
    expect(await transactions()).toEqual([expect.objectContaining({ bankAccountId: account.body.id, value: 45.9 })]);
  });

  it('revalidates manual edits and records the updated expense only after confirmation', async () => {
    const original = await prepare().expect(200);
    const [account, category] = await Promise.all([
      prisma.bankAccount.create({ data: { userId, name: 'Wallet', type: 'CASH', initialBalance: 0, color: '#fff' } }),
      prisma.category.create({ data: { userId, name: 'Rail', icon: 'transport', type: 'OUTCOME' } }),
    ]);
    const updated = await request(app.getHttpServer()).post(messages).set('Authorization', token)
      .send({
        timeZone,
        draft: {
          name: 'Train ticket', amountCents: 5025, dateText: '2026-12-03',
          bankAccountId: account.id, categoryId: category.id,
        },
      }).expect(200);

    expect(updated.body).toMatchObject({
      kind: 'proposal',
      preview: {
        name: 'Train ticket', amountCents: 5025, date: '2026-12-03',
        account: 'Wallet', bankAccountId: account.id, category: 'Rail', categoryId: category.id,
      },
    });
    expect(updated.body.proposalId).not.toBe(original.body.proposalId);
    expect(extract).toHaveBeenCalledTimes(1);
    expect(await transactions()).toHaveLength(0);

    await confirm(updated.body.proposalId).expect(200);
    expect(await transactions()).toEqual([expect.objectContaining({
      name: 'Train ticket', value: 50.25, date: new Date('2026-12-03T15:00:00Z'),
      bankAccountId: account.id, categoryId: category.id,
    })]);
  });

  it('proposes the only account when a complete expense does not name one', async () => {
    extract.mockResolvedValueOnce({ ...intent, accountName: null });
    const result = await prepare({ ...example, message: 'Gastei R$ 45,90 no almoço em 02/12/2026.' }).expect(200);

    expect(result.body).toMatchObject({
      kind: 'proposal',
      preview: { name: 'Almoço', amountCents: 4590, date: '2026-12-02', account: 'Carteira', category: 'Food' },
    });
    expect(await transactions()).toHaveLength(0);
  });

  it('asks which account to use when none was named and several are available', async () => {
    await prisma.bankAccount.create({
      data: { userId, name: 'Reserva', type: 'CASH', initialBalance: 0, color: '#fff' },
    });
    extract.mockResolvedValueOnce({ ...intent, accountName: null });
    const result = await prepare().expect(200);

    expect(result.body).toMatchObject({
      kind: 'clarification', field: 'accountName',
      options: [{ name: 'Carteira' }, { name: 'Reserva' }],
    });
    expect(await transactions()).toHaveLength(0);
  });

  it('asks about a named account that does not exist even when only one account is available', async () => {
    extract.mockResolvedValueOnce({ ...intent, accountName: 'Conta digital' });
    const result = await prepare({ ...example, message: 'Gastei R$ 45,90 no almoço na Conta digital em 02/12/2026, alimentação.' }).expect(200);

    expect(result.body).toMatchObject({
      kind: 'clarification', field: 'accountName', options: [{ name: 'Carteira' }],
    });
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
      kind: 'clarification', field: 'categoryName', options: [{ id: ownCategory.id, name: 'Food' }],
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

  it.each(['creation', 'deletion'])('confirmation rolls back %s and its receipt', async operation => {
    const before = operation === 'deletion' ? [await seedTransaction()] : [];
    const id = operation === 'deletion'
      ? (await selectForDeletion(before[0].id).expect(200)).body.proposalId
      : await proposalId();
    await prisma.$executeRawUnsafe(
      `ALTER TABLE expense_chat_proposals ADD CONSTRAINT expense_chat_forced_failure CHECK (transaction_id IS NULL) NOT VALID`,
    );
    try {
      await confirm(id).expect(500);
      expect(await transactions()).toEqual(before);
      const proposal = await prisma.expenseChatProposal.findUniqueOrThrow({ where: { id } });
      expect(proposal.transactionId).toBeNull();
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE expense_chat_proposals DROP CONSTRAINT expense_chat_forced_failure');
    }
    await confirm(id).expect(200);
    expect(await transactions()).toHaveLength(operation === 'deletion' ? 0 : 1);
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
    const fetchMock = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({ message: { content: JSON.stringify(intent) } }));
    provider('ollama', 'http://127.0.0.1:51434');
    await prepare().expect(200);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(['http://127.0.0.1:51434/api/chat']);
    expect(new Headers(fetchMock.mock.calls[0][1].headers).has('x-goog-api-key')).toBe(false);
  });

  it('chat contract is shared across provider adapters', async () => {
    const missingAmount = { ...intent, amountCents: null };
    const unsupported = { ...intent, scope: 'single', kind: 'unsupported' };
    const fetchMock = vi.spyOn(global, 'fetch')
      .mockImplementation(async (url, options) => {
        const body = JSON.parse(String(options.body));
        const local = String(url).includes('127.0.0.1');
        const message = local ? body.messages[1].content : body.contents[0].parts[0].text;
        const modelResponses = {
          'Almoço na Carteira': missingAmount,
          'Edite a despesa': unsupported,
          [deleteExample.message]: deleteIntent,
        };
        const output = modelResponses[message] ?? intent;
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
        action: 'CREATE_EXPENSE',
        proposalId: expect.any(String),
        preview: {
          name: 'Almoço', amountCents: 4590, date: '2026-12-02', account: 'Carteira', category: 'Food',
          bankAccountId: expect.any(String), categoryId: expect.any(String),
        },
      });
      const receipt = await confirm(proposal.body.proposalId).expect(200);
      expect(receipt.body).toEqual({ action: 'CREATE_EXPENSE', transactionId: expect.any(String) });

      const clarification = await prepare({ message: 'Almoço na Carteira', timeZone }).expect(200);
      expect(clarification.body).toEqual({
        kind: 'clarification',
        draft: { name: 'Almoço', dateText: '02/12/2026', accountName: 'Carteira', categoryName: 'Alimentação' },
        field: 'amountCents',
        message: 'How much did you spend in BRL?',
      });
      const answered = await request(app.getHttpServer()).post(messages).set('Authorization', token)
        .send({ message: 'R$ 45,90', draft: clarification.body.draft, missingField: 'amountCents', timeZone }).expect(200);
      expect(answered.body).toMatchObject({ kind: 'proposal', action: 'CREATE_EXPENSE', preview: { amountCents: 4590 } });

      const rejected = await prepare({ message: 'Edite a despesa', timeZone }).expect(200);
      expect(rejected.body).toEqual({ kind: 'unsupported', message: 'Try one request about your accounts, transactions, or dashboard.' });

      const deletion = await prepare(deleteExample).expect(200);
      expect(deletion.body).toMatchObject({ kind: 'proposal', action: 'DELETE_EXPENSE' });
      const deletionReceipt = await confirm(deletion.body.proposalId).expect(200);
      expect(deletionReceipt.body).toEqual({ action: 'DELETE_EXPENSE', transactionId: receipt.body.transactionId });
      expect(await transactions()).toHaveLength(0);
    }
    const localBodies = fetchMock.mock.calls.slice(0, 5).map(([, options]) => JSON.parse(String(options.body)));
    expect(localBodies[2].messages[0].content).toBe(localBodies[0].messages[0].content);
    expect(localBodies[2].messages[1].content).toContain('amountCents');
    const hostedCalls = fetchMock.mock.calls.slice(5);
    expect(hostedCalls).toHaveLength(5);
    for (const [url, options] of hostedCalls) {
      expect(String(url)).toBe('https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent');
      expect(new Headers(options.headers).get('x-goog-api-key')).toBe('test-key');
    }
  });

  it('messages does not fall back to hosted inference', async () => {
    const fetchMock = vi.spyOn(global, 'fetch')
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
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      const cleanup = vi.spyOn(service, 'removeExpired');
      service.onModuleInit();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(cleanup).toHaveBeenCalledTimes(1);
      await cleanup.mock.results[0].value;
    } finally {
      service.onModuleDestroy();
      vi.useRealTimers();
    }
    const retained = await prisma.expenseChatProposal.findMany({ where: { userId }, select: { id: true } });
    expect(retained.map(proposal => proposal.id).sort()).toEqual([current, currentReceipt].sort());
  });

  it('requires confirmation for a dictated expense', async () => {
    const clip = makeWebmClip({ seconds: 1 });
    const dictated = await request(app.getHttpServer())
      .post('/transaction-chat/transcriptions')
      .set('Authorization', token)
      .attach('audio', clip, { filename: 'dictation.webm', contentType: 'audio/webm' })
      .expect(200);

    expect(dictated.body).toEqual({
      text: 'Gastei 45 reais e 90 centavos no almoço em 02/12/2026 na carteira, alimentação.',
    });
    expect(await transactions()).toHaveLength(0);
    expect(await prisma.expenseChatProposal.count({ where: { userId } })).toBe(0);

    const prepared = await prepare({ message: dictated.body.text, timeZone }).expect(200);
    expect(prepared.body).toMatchObject({
      kind: 'proposal',
      action: 'CREATE_EXPENSE',
      preview: { name: 'Almoço', amountCents: 4590, date: '2026-12-02', account: 'Carteira', category: 'Food' },
    });
    expect(await transactions()).toHaveLength(0);
    const beforeConfirmAccounts = await request(app.getHttpServer()).get('/bank-accounts').set('Authorization', token).expect(200);
    expect(beforeConfirmAccounts.body[0].currentBalance).toBe(100);

    await confirm(prepared.body.proposalId).expect(200);
    const saved = await transactions();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ name: 'Almoço', value: 45.9, type: 'OUTCOME' });
    const afterConfirmAccounts = await request(app.getHttpServer()).get('/bank-accounts').set('Authorization', token).expect(200);
    expect(afterConfirmAccounts.body[0].currentBalance).toBe(54.1);
  });
});
