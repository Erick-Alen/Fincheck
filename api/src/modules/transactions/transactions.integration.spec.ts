import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createIntegrationApp } from '../../../test/create-integration-app';
import { TransactionType } from './entities/Transaction';

const { INCOME, OUTCOME } = TransactionType;
const period = { year: 2026, month: 11 };
const decemberDate = '2026-12-10T12:00:00.000Z';

type TestUser = {
  token: string;
  incomeCategoryId: string;
  expenseCategoryId: string;
};

describe('Accounts and transactions API', () => {
  let integration: Awaited<ReturnType<typeof createIntegrationApp>>;
  let owner: TestUser;
  const fixtureUserIds: string[] = [];

  async function createUser(): Promise<TestUser> {
    const user = await integration.prisma.user.create({
      data: {
        name: 'Financial integration test',
        email: `${randomUUID()}@example.test`,
        password: 'unused',
        categories: {
          create: [
            { name: 'Freelance', icon: 'freelance', type: INCOME },
            { name: 'Alimentação', icon: 'food', type: OUTCOME },
          ],
        },
      },
      include: { categories: true },
    });
    fixtureUserIds.push(user.id);
    const jwt = integration.app.get(JwtService);
    return {
      token: `Bearer ${jwt.sign({ sub: user.id })}`,
      incomeCategoryId: user.categories.find(category => category.type === INCOME).id,
      expenseCategoryId: user.categories.find(category => category.type === OUTCOME).id,
    };
  }

  function http() {
    return request(integration.app.getHttpServer());
  }

  async function createAccount(user: TestUser, name: string, initialBalance: number): Promise<string> {
    const response = await http().post('/bank-accounts').set('Authorization', user.token)
      .send({ name, initialBalance, type: 'CASH', color: '#16836b' })
      .expect(201);
    return response.body.id;
  }

  function listTransactions(
    user: TestUser,
    filters: { month?: number; bankAccountId?: string; type?: TransactionType } = {},
  ) {
    return http().get('/transactions').set('Authorization', user.token).query({ ...period, ...filters });
  }

  async function balances(user: TestUser) {
    const response = await http().get('/bank-accounts').set('Authorization', user.token).expect(200);
    const accounts: { id: string; currentBalance: number }[] = response.body;
    return Object.fromEntries(accounts.map(({ id, currentBalance }) => [id, currentBalance]));
  }

  function expense(user: TestUser, bankAccountId: string) {
    return {
      bankAccountId, categoryId: user.expenseCategoryId,
      name: 'Almoço', value: 45.9, date: decemberDate, type: OUTCOME,
    };
  }

  async function addExpense(user: TestUser, bankAccountId: string, date = decemberDate): Promise<string> {
    const response = await http().post('/transactions').set('Authorization', user.token)
      .send({ ...expense(user, bankAccountId), date })
      .expect(201);
    return response.body.id;
  }

  async function addIncome(user: TestUser, bankAccountId: string): Promise<string> {
    const response = await http().post('/transactions').set('Authorization', user.token)
      .send({
        bankAccountId, categoryId: user.incomeCategoryId,
        name: 'Freelance', value: 50, date: decemberDate, type: INCOME,
      })
      .expect(201);
    return response.body.id;
  }

  beforeAll(async () => {
    integration = await createIntegrationApp();
  });

  beforeEach(async () => {
    owner = await createUser();
  });

  afterEach(async () => {
    if (fixtureUserIds.length) {
      await integration.prisma.user.deleteMany({ where: { id: { in: fixtureUserIds } } });
      fixtureUserIds.length = 0;
    }
  });

  afterAll(async () => {
    await integration?.close();
  });

  it('adds income, subtracts a decimal expense, and restores only its account balance on deletion', async () => {
    const wallet = await createAccount(owner, 'Carteira', 100);
    const savings = await createAccount(owner, 'Reserva', 60);
    const incomeId = await addIncome(owner, wallet);
    const expenseId = await addExpense(owner, wallet);

    expect(await balances(owner)).toEqual({ [wallet]: expect.closeTo(104.1, 2), [savings]: 60 });
    const recorded = await listTransactions(owner).expect(200);
    expect(recorded.body).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: incomeId, bankAccountId: wallet, value: 50, type: INCOME }),
      expect.objectContaining({ id: expenseId, bankAccountId: wallet, value: 45.9, type: OUTCOME }),
    ]));
    expect(recorded.body).toHaveLength(2);

    await http().delete(`/transactions/${expenseId}`).set('Authorization', owner.token).expect(204);
    expect(await balances(owner)).toEqual({ [wallet]: 150, [savings]: 60 });
    const remaining = await listTransactions(owner).expect(200);
    expect(remaining.body).toEqual([expect.objectContaining({ id: incomeId })]);
  });

  it('updates both balances when an expense moves to another account at a new value', async () => {
    const source = await createAccount(owner, 'Carteira', 100);
    const destination = await createAccount(owner, 'Reserva', 60);
    const expenseId = await addExpense(owner, source);
    expect(await balances(owner)).toEqual({ [source]: expect.closeTo(54.1, 2), [destination]: 60 });

    await http().put(`/transactions/${expenseId}`).set('Authorization', owner.token)
      .send({ ...expense(owner, destination), name: 'Almoço corrigido', value: 25 })
      .expect(200);
    expect(await balances(owner)).toEqual({ [source]: 100, [destination]: 35 });
    const transactions = await listTransactions(owner).expect(200);
    expect(transactions.body).toEqual([
      expect.objectContaining({ id: expenseId, bankAccountId: destination, name: 'Almoço corrigido', value: 25 }),
    ]);
  });

  it('deleting an account removes its transactions and preserves the other account and transactions', async () => {
    const removed = await createAccount(owner, 'Carteira', 100);
    const retained = await createAccount(owner, 'Reserva', 60);
    await addExpense(owner, removed, '2026-11-05T12:00:00.000Z');
    await addIncome(owner, removed);
    const survivingId = await addExpense(owner, retained);

    await http().delete(`/bank-accounts/${removed}`).set('Authorization', owner.token).expect(204);

    expect(await balances(owner)).toEqual({ [retained]: expect.closeTo(14.1, 2) });
    const december = await listTransactions(owner).expect(200);
    expect(december.body).toEqual([expect.objectContaining({ id: survivingId })]);
    const november = await listTransactions(owner, { month: 10 }).expect(200);
    expect(november.body).toEqual([]);
  });

  it('includes the first instant of a month, excludes the next month, and combines account and type filters', async () => {
    const wallet = await createAccount(owner, 'Carteira', 100);
    const savings = await createAccount(owner, 'Reserva', 60);
    await addExpense(owner, wallet, '2026-11-30T23:59:59.999Z');
    const first = await addExpense(owner, wallet, '2026-12-01T00:00:00.000Z');
    const last = await addExpense(owner, wallet, '2026-12-31T23:59:59.999Z');
    await addExpense(owner, wallet, '2027-01-01T00:00:00.000Z');
    await addExpense(owner, savings);
    await addIncome(owner, wallet);

    const filtered = await listTransactions(owner, { bankAccountId: wallet, type: OUTCOME }).expect(200);
    expect(filtered.body).toHaveLength(2);
    expect(filtered.body).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first, date: '2026-12-01T00:00:00.000Z' }),
      expect.objectContaining({ id: last, date: '2026-12-31T23:59:59.999Z' }),
    ]));
  });

  it('lists only the signed-in user accounts and transactions, even for an explicit foreign-account filter', async () => {
    const other = await createUser();
    const ownAccount = await createAccount(owner, 'Carteira', 100);
    const foreignAccount = await createAccount(other, 'Carteira', 200);
    const ownExpense = await addExpense(owner, ownAccount);
    const foreignExpense = await addExpense(other, foreignAccount);

    expect(await balances(owner)).toEqual({ [ownAccount]: expect.closeTo(54.1, 2) });
    expect(await balances(other)).toEqual({ [foreignAccount]: expect.closeTo(154.1, 2) });
    const ownTransactions = await listTransactions(owner).expect(200);
    const otherTransactions = await listTransactions(other).expect(200);
    const foreignFilter = await listTransactions(owner, { bankAccountId: foreignAccount }).expect(200);
    expect(ownTransactions.body).toEqual([expect.objectContaining({ id: ownExpense })]);
    expect(otherTransactions.body).toEqual([expect.objectContaining({ id: foreignExpense })]);
    expect(foreignFilter.body).toEqual([]);
  });

  it('rejects writes involving another user account, category, or transaction without changing either ledger', async () => {
    const other = await createUser();
    const ownAccount = await createAccount(owner, 'Carteira', 100);
    const foreignAccount = await createAccount(other, 'Carteira', 200);
    const ownExpense = await addExpense(owner, ownAccount);
    const foreignExpense = await addExpense(other, foreignAccount);
    const payload = expense(owner, ownAccount);

    for (const foreignPart of [
      { bankAccountId: foreignAccount },
      { categoryId: other.expenseCategoryId },
    ]) {
      await http().post('/transactions').set('Authorization', owner.token)
        .send({ ...payload, ...foreignPart }).expect(404);
      await http().put(`/transactions/${ownExpense}`).set('Authorization', owner.token)
        .send({ ...payload, ...foreignPart }).expect(404);
    }
    await http().put(`/transactions/${foreignExpense}`).set('Authorization', owner.token)
      .send({ ...payload, name: 'Alteração indevida', value: 1 }).expect(404);
    await http().delete(`/transactions/${foreignExpense}`).set('Authorization', owner.token).expect(404);
    await http().delete(`/bank-accounts/${foreignAccount}`).set('Authorization', owner.token).expect(404);

    expect(await balances(owner)).toEqual({ [ownAccount]: expect.closeTo(54.1, 2) });
    expect(await balances(other)).toEqual({ [foreignAccount]: expect.closeTo(154.1, 2) });
    const ownTransactions = await listTransactions(owner).expect(200);
    const otherTransactions = await listTransactions(other).expect(200);
    expect(ownTransactions.body).toEqual([expect.objectContaining({ id: ownExpense, ...payload })]);
    expect(otherTransactions.body).toEqual([
      expect.objectContaining({ id: foreignExpense, ...expense(other, foreignAccount) }),
    ]);
  });

  it.each([0, -0.01])('rejects a transaction value of %s before changing the ledger', async value => {
    const wallet = await createAccount(owner, 'Carteira', 100);
    await http().post('/transactions').set('Authorization', owner.token)
      .send({ ...expense(owner, wallet), value }).expect(400);
    expect(await balances(owner)).toEqual({ [wallet]: 100 });
    const transactions = await listTransactions(owner).expect(200);
    expect(transactions.body).toEqual([]);
  });

  it('requires an authenticated session for financial endpoints', async () => {
    await http().get('/bank-accounts').expect(401);
    await http().get('/transactions').query(period).expect(401);
  });
});
