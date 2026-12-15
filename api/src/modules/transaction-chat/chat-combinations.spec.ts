import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from 'src/shared/database/prisma.service';
import { createIntegrationApp } from '../../../test/create-integration-app';
import { defaultCategories } from '../categories/default-categories';
import { configuredExpenseExtractor } from './expense-model.provider';
import { groundChatSteps } from './multi-step-grounding';
import { TransactionChatService } from './transaction-chat.service';

const messagesPath = '/transaction-chat/messages';
const confirmPath = (id: string) => `/transaction-chat/proposals/${id}/confirm`;
const timeZone = 'America/Sao_Paulo';

describe('Queued clause boundaries', () => {
  const coffee = { kind: 'create_expense', name: 'Café', amountCents: 3000 } as const;
  const lunch = { kind: 'create_expense', name: 'Almoço', amountCents: 3000 } as const;

  it.each([
    'paguei 30 e o almoço ficou sem valor',
    'paguei R$ 30, hoje o almoço ficou sem valor',
    'paguei R$ 30 e na Carteira o almoço ficou sem valor',
    'paguei R$ 30 depois o almoço ficou sem valor',
  ])('rejects an amount assigned across an ambiguous boundary (%s)', (tail) => {
    const message = `Pedi o café e ${tail}.`;
    expect(groundChatSteps(message, [coffee, lunch])).toEqual({ kind: 'unsupported' });
    expect(groundChatSteps(message, [
      { ...coffee, clause: 'Pedi o café' },
      { ...lunch, clause: tail },
    ])).toEqual({ kind: 'unsupported' });
  });

  it('rejects account changes assigned to a later expense or account', () => {
    const wallet = { kind: 'update_account', accountName: 'Carteira', clause: 'Abra a Carteira' } as const;
    const balanceTail = 'mude para saldo de 500 e o almoço ficou sem valor';
    const accountTail = 'mude para cor verde e tipo corrente e na Reserva mude depois';
    expect(groundChatSteps(`Abra a Carteira e ${balanceTail}.`, [
      { ...wallet, openingCents: 50000 },
      { ...lunch, amountCents: 50000, clause: balanceTail },
    ])).toEqual({ kind: 'unsupported' });
    expect(groundChatSteps(`Abra a Carteira e ${accountTail}.`, [
      wallet,
      { kind: 'update_account', accountName: 'Reserva', clause: accountTail, color: '#40C057', accountType: 'CHECKING' },
    ])).toEqual({ kind: 'unsupported' });
  });

  it.each([
    'registrei uma despesa hoje na Carteira',
    'na Carteira registrei uma despesa hoje',
    'nesta conta registrei uma despesa hoje',
    'para o almoço registrei uma despesa hoje',
  ])('keeps the payment with the first expense when the second expense has no name (%s)', (second) => {
    const first = 'Pedi o café e paguei R$ 30';
    const draft = { kind: 'create_expense', amountCents: 3000 } as const;
    expect(groundChatSteps(`${first} e ${second}.`, [
      { ...coffee, clause: first },
      { ...draft, clause: second },
    ])).toEqual({
      kind: 'steps',
      steps: [coffee, { kind: 'create_expense' }],
    });
    expect(groundChatSteps(`${first} e ${second}.`, [
      { ...coffee, clause: 'Pedi o café' },
      { ...draft, clause: `paguei R$ 30 e ${second}` },
    ])).toEqual({ kind: 'unsupported' });
  });

  it.each([
    ['registre R$ 20 de almoço na Carteira', undefined],
    ['registre R$ 20 de almoço ontem na Carteira', 'ontem'],
  ])('uses the date in the active clause and omits a copied category (%s)', (second, expectedDate) => {
    const first = 'Lance R$ 30 de café hoje na Carteira, categoria Alimentação';
    const shared = { dateText: 'hoje', accountName: 'Carteira', categoryName: 'Food' };
    expect(groundChatSteps(`${first} e ${second}.`, [
      { ...coffee, ...shared, clause: first },
      { ...lunch, ...shared, clause: second, amountCents: 2000 },
    ])).toEqual({
      kind: 'steps',
      steps: [
        { ...coffee, ...shared },
        { ...lunch, amountCents: 2000, accountName: 'Carteira', ...(expectedDate ? { dateText: expectedDate } : {}) },
      ],
    });
  });

  it('accepts first-person action verbs and temporal leads', () => {
    expect(groundChatSteps('Paguei R$ 30 no café, hoje lancei R$ 20 de almoço.', [
      coffee,
      { ...lunch, amountCents: 2000 },
    ])).toEqual({
      kind: 'steps',
      steps: [coffee, { ...lunch, amountCents: 2000 }],
    });
  });
});

describe('Chat action combinations', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let close: () => Promise<void>;
  let userId: string;
  let token: string;
  const extract = vi.fn();

  beforeAll(async () => {
    ({ app, prisma, close } = await createIntegrationApp({ extract }));
  });

  afterAll(async () => {
    await close();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    extract.mockReset();
    await prisma.expenseChatProposal.deleteMany();
    await prisma.transaction.deleteMany();
    await prisma.bankAccount.deleteMany();
    await prisma.category.deleteMany();
    await prisma.user.deleteMany();

    const user = await prisma.user.create({
      data: {
        email: `combo-${randomUUID()}@fincheck.local`,
        name: 'Combo User',
        password: 'hashed-password',
        categories: { createMany: { data: defaultCategories } },
      },
    });
    userId = user.id;
    token = `Bearer ${await app.get(JwtService).signAsync({ sub: userId })}`;
  });

  function postMessages(body: Record<string, unknown>, authHeader: string | null = token) {
    const req = request(app.getHttpServer()).post(messagesPath);
    if (authHeader) req.set('Authorization', authHeader);
    return req.send(body);
  }

  function postConfirm(proposalId: string) {
    return request(app.getHttpServer()).post(confirmPath(proposalId)).set('Authorization', token);
  }

  it.each([2, 3, 4, 5])('decomposes a multi-action message into step 1 and remainingSteps (%i actions)', async total => {
    await prisma.bankAccount.create({
      data: { userId, name: 'Carteira', type: 'CASH', color: '#40C057', initialBalance: 500 },
    });

    const steps = [
      {
        kind: 'create_expense',
        clause: 'Gastei R$ 30 no café hoje na Carteira, categoria Alimentação',
        name: 'Café',
        amountCents: 3000,
        dateText: 'hoje',
        accountName: 'Carteira',
        categoryName: 'Alimentação',
      },
      {
        kind: 'create_income',
        clause: 'recebi R$ 200 de Freelance hoje na Carteira, categoria Salário',
        name: 'Freelance',
        amountCents: 20000,
        dateText: 'hoje',
        accountName: 'Carteira',
        categoryName: 'Salário',
      },
      {
        kind: 'get_balance',
        clause: 'mostre meu saldo',
      },
      { kind: 'list_accounts', clause: 'liste minhas contas' },
      { kind: 'list_categories', clause: 'liste minhas categorias' },
    ].slice(0, total);
    extract.mockResolvedValueOnce({ scope: 'multiple', kind: 'create_expense', steps });

    const res = await postMessages({
      timeZone,
      message: steps.map(step => step.clause).join('; '),
    }).expect(200);

    expect(extract).toHaveBeenCalledTimes(1);
    expect(res.body).toMatchObject({
      kind: 'proposal',
      action: 'CREATE_EXPENSE',
      stepProgress: { current: 1, total },
      preview: {
        name: 'Café',
        amountCents: 3000,
        account: 'Carteira',
        category: 'Food',
      },
    });
    expect(res.body.remainingSteps.map(step => step.kind)).toEqual(steps.slice(1).map(step => step.kind));
    expect(res.body.remainingSteps[0]).toMatchObject({
      kind: 'create_income',
      name: 'Freelance',
      amountCents: 20000,
      accountName: 'Carteira',
    });
  });

  it('resolves a newly created account across sequential queued steps', async () => {
    extract.mockResolvedValueOnce({
      scope: 'multiple',
      kind: 'create_account',
      steps: [
        {
          kind: 'create_account',
          clause: 'Crie uma conta chamada PicPay do tipo dinheiro na cor verde com saldo inicial de 16 mil reais',
          name: 'PicPay',
          accountType: 'CASH',
          color: '#00FF00',
          openingCents: 1600000,
        },
        {
          kind: 'create_expense',
          targetName: 'PicPay',
          clause: 'tire 45,90 reais dali para o almoço em 2026-11-18, categoria Alimentação',
          name: 'Almoço',
          amountCents: 4590,
          dateText: '2026-11-18',
          accountName: 'PicPay',
          categoryName: 'Alimentação',
        },
      ],
    });

    const step1 = await postMessages({
      timeZone,
      message:
        'Crie uma conta chamada PicPay do tipo dinheiro na cor verde com saldo inicial de 16 mil reais e tire 45,90 reais dali para o almoço em 2026-11-18, categoria Alimentação.',
    }).expect(200);

    expect(step1.body).toMatchObject({
      kind: 'action_proposal',
      action: 'CREATE_ACCOUNT',
      stepProgress: { current: 1, total: 2 },
    });
    expect(step1.body.remainingSteps).toHaveLength(1);
    expect(step1.body.remainingSteps[0]).toMatchObject({
      kind: 'create_expense',
      name: 'Almoço',
      amountCents: 4590,
      accountName: 'PicPay',
    });
    expect(await prisma.bankAccount.count({ where: { userId } })).toBe(0);

    await postConfirm(step1.body.proposalId).expect(200);
    const createdAccount = await prisma.bankAccount.findFirstOrThrow({ where: { userId, name: 'PicPay' } });
    expect(createdAccount).toMatchObject({
      name: 'PicPay',
      type: 'CASH',
      color: '#40C057',
      initialBalance: 16000,
    });

    const step2 = await postMessages({
      timeZone,
      queuedStep: step1.body.remainingSteps[0],
      remainingSteps: [],
      stepProgress: { current: 2, total: 2 },
    }).expect(200);

    expect(extract).toHaveBeenCalledTimes(1);
    expect(step2.body).toMatchObject({
      kind: 'proposal',
      action: 'CREATE_EXPENSE',
      stepProgress: { current: 2, total: 2 },
      remainingSteps: [],
      preview: {
        name: 'Almoço',
        amountCents: 4590,
        date: '2026-11-18',
        account: 'PicPay',
        bankAccountId: createdAccount.id,
        category: 'Food',
      },
    });

    await postConfirm(step2.body.proposalId).expect(200);
    const savedTransactions = await prisma.transaction.findMany({ where: { userId } });
    expect(savedTransactions).toEqual([
      expect.objectContaining({
        name: 'Almoço',
        value: 45.9,
        type: 'OUTCOME',
        bankAccountId: createdAccount.id,
      }),
    ]);
  });

  it.each([false, true])('grounds each queued step against its own clause without cross-step amount leakage (reused model clause: %s)', async reusedClause => {
    const accountClause = 'Crie uma conta Mercado Pago com a cor amarela e saldo inicial de seis mil e quinhentos e cinco reais e quarenta e seis centavos';
    extract.mockResolvedValueOnce({
      scope: 'multiple',
      kind: 'create_account',
      steps: [
        {
          kind: 'create_account',
          clause: accountClause,
          name: 'Mercado Pago',
          accountType: 'CHECKING',
          color: 'FFFF00',
          openingCents: 605546,
        },
        {
          kind: 'create_expense',
          clause: reusedClause ? accountClause : 'registre um café hoje nela na categoria Alimentação',
          name: 'Café',
          amountCents: 650546,
          dateText: 'hoje',
          accountName: 'Conta Inventada',
          categoryName: 'Alimentação',
        },
      ],
    });

    const res = await postMessages({
      timeZone,
      message:
        'Crie uma conta Mercado Pago com a cor amarela e saldo inicial de seis mil e quinhentos e cinco reais e quarenta e seis centavos e registre um café hoje nela na categoria Alimentação.',
    }).expect(200);

    expect(res.body).toMatchObject({
      kind: 'action_options',
      message: 'Which account type should I use?',
      stepProgress: { current: 1, total: 2 },
    });
    expect(res.body.options[0].fields).toEqual([
      { label: 'Account', detail: 'Mercado Pago' },
      { label: 'Type', detail: 'Checking account' },
      { label: 'Opening balance', detail: 'R$\u00a06.505,46' },
      { label: 'Color', detail: '#FAB005' },
    ]);

    expect(res.body.remainingSteps).toHaveLength(1);
    expect(res.body.remainingSteps[0].amountCents).toBeUndefined();
    expect(res.body.remainingSteps[0].accountName).toBe('Mercado Pago');
  });

  it.each([
    ['O café deu', 'R$ 30, o almoço foi depois.'],
    ['Paguei o café depois das 8 por R$ 30,', 'o almoço ficou sem valor.'],
    ['Paguei o café no Google Pay por R$ 30,', 'o almoço ficou sem valor.'],
    ['Anote a lista do café por R$ 30,', 'o almoço ficou sem valor.'],
    ['Paguei o café ao Dr. João por R$ 30,', 'o almoço ficou sem valor.'],
    ['Pedi o café e paguei R$ 30,', 'o almoço ficou sem valor.'],
    ['Pedi o café e paguei R$ 30', 'e o almoço ficou sem valor.'],
    ['Pedi o café', 'e paguei R$ 30, comprei o almoço hoje.'],
  ])('grounds each queued step against its own clause without cross-step amount leakage when action boundaries are ambiguous (%s)', async (firstClause, secondClause) => {
    extract.mockResolvedValueOnce({
      scope: 'multiple',
      kind: 'create_expense',
      steps: [
        { kind: 'create_expense', clause: firstClause, name: 'Café', amountCents: 3000 },
        { kind: 'create_expense', clause: secondClause, name: 'Almoço', amountCents: 3000 },
      ],
    });
    const res = await postMessages({
      timeZone,
      message: `${firstClause} ${secondClause}`,
    }).expect(200);
    expect(res.body.kind).toBe('unsupported');
    expect(await prisma.expenseChatProposal.count({ where: { userId } })).toBe(0);
  });

  it('grounds each queued step against its own clause without cross-step amount leakage across coordinated verbs, homographs, and account updates', async () => {
    await prisma.bankAccount.create({
      data: { userId, name: 'Carteira', type: 'CASH', color: '#40C057', initialBalance: 100 },
    });

    const cases = [
      {
        message: 'Pedi o café hoje na Carteira, categoria Alimentação e paguei R$ 30, comprei o almoço hoje.',
        step1: { kind: 'create_expense', clause: 'Pedi o café hoje na Carteira, categoria Alimentação e paguei R$ 30', name: 'Café', amountCents: 3000, dateText: 'hoje', accountName: 'Carteira', categoryName: 'Alimentação' },
        step2: { kind: 'create_expense', clause: 'comprei o almoço hoje', name: 'Almoço', amountCents: 3000, dateText: 'hoje', accountName: 'Carteira', categoryName: 'Alimentação' },
        expectedAmount1: 3000,
      },
      {
        message: 'I ordered coffee today in Carteira, category Food and paid R$ 30, bought lunch today.',
        step1: { kind: 'create_expense', clause: 'I ordered coffee today in Carteira, category Food and paid R$ 30', name: 'coffee', amountCents: 3000, dateText: 'today', accountName: 'Carteira', categoryName: 'Food' },
        step2: { kind: 'create_expense', clause: 'bought lunch today', name: 'lunch', amountCents: 3000, dateText: 'today', accountName: 'Carteira', categoryName: 'Food' },
        expectedAmount1: 3000,
      },
      {
        message: 'Gastei no jantar hoje na Carteira, categoria Alimentação e show R$ 120, comprei a pipoca hoje.',
        step1: { kind: 'create_expense', clause: 'Gastei no jantar hoje na Carteira, categoria Alimentação e show R$ 120', name: 'jantar', amountCents: 12000, dateText: 'hoje', accountName: 'Carteira', categoryName: 'Alimentação' },
        step2: { kind: 'create_expense', clause: 'comprei a pipoca hoje', name: 'pipoca', amountCents: 12000, dateText: 'hoje', accountName: 'Carteira', categoryName: 'Alimentação' },
        expectedAmount1: 12000,
      },
    ];

    for (const item of cases) {
      extract.mockResolvedValueOnce({
        scope: 'multiple',
        kind: 'create_expense',
        steps: [item.step1, item.step2],
      });
      const res = await postMessages({ timeZone, message: item.message }).expect(200);
      expect(res.body).toMatchObject({
        kind: 'proposal',
        action: 'CREATE_EXPENSE',
        preview: { amountCents: item.expectedAmount1 },
      });
      expect(res.body.remainingSteps[0].amountCents).toBeUndefined();
    }

    extract.mockResolvedValueOnce({
      scope: 'multiple',
      kind: 'update_account',
      steps: [
        { kind: 'update_account', clause: 'Fui no app e mude a Carteira para saldo de R$ 500', accountName: 'Carteira', openingCents: 50000 },
        { kind: 'create_expense', clause: 'o almoço ficou sem valor', name: 'Almoço', amountCents: 50000 },
      ],
    });
    const ambiguousAccountUpdate = await postMessages({
      timeZone,
      message: 'Fui no app e mude a Carteira para saldo de R$ 500, o almoço ficou sem valor.',
    }).expect(200);
    expect(ambiguousAccountUpdate.body.kind).toBe('unsupported');
  });

  it('prompts for an omitted queued account even when only one account exists', async () => {
    const account = await prisma.bankAccount.create({
      data: { userId, name: 'Carteira', type: 'CASH', color: '#40C057', initialBalance: 100 },
    });
    const stepProgress = { current: 2, total: 2 };
    const res = await postMessages({
      timeZone,
      stepProgress,
      queuedStep: { kind: 'create_expense', name: 'Almoço', amountCents: 2000, dateText: 'hoje', categoryName: 'Food' },
      remainingSteps: [],
    }).expect(200);
    expect(res.body).toMatchObject({
      kind: 'clarification',
      field: 'accountName',
      options: [{ id: account.id }],
      stepProgress,
    });
    const resumed = await postMessages({
      timeZone,
      stepProgress,
      draft: { ...res.body.draft, bankAccountId: account.id },
      remainingSteps: [],
    }).expect(200);
    expect(resumed.body).toMatchObject({ kind: 'proposal', stepProgress });
  });

  it('preserves remainingSteps across account and transaction clarifications', async () => {
    extract.mockResolvedValueOnce({
      scope: 'multiple',
      kind: 'create_account',
      steps: [
        {
          kind: 'create_account',
          clause: 'Crie uma conta chamada Reserva com saldo inicial de 500 reais',
          name: 'Reserva',
          openingCents: 50000,
        },
        {
          kind: 'create_expense',
          clause: 'lance um almoço hoje nela',
          name: 'Almoço',
          dateText: 'hoje',
          accountName: 'Reserva',
        },
      ],
    });

    const missingColor = await postMessages({
      timeZone,
      message: 'Crie uma conta chamada Reserva com saldo inicial de 500 reais e lance um almoço hoje nela.',
    }).expect(200);

    expect(missingColor.body).toMatchObject({
      kind: 'notice',
      message: 'Include a color for the new account (for example, green or #12B886).',
      stepProgress: { current: 1, total: 2 },
      pendingAccountStep: expect.objectContaining({
        kind: 'create_account',
        name: 'Reserva',
        openingCents: 50000,
      }),
    });
    expect(missingColor.body.remainingSteps).toHaveLength(1);

    const missingAccountType = await postMessages({
      timeZone,
      message: 'cor verde',
      queuedStep: missingColor.body.pendingAccountStep,
      remainingSteps: missingColor.body.remainingSteps,
      stepProgress: missingColor.body.stepProgress,
    }).expect(200);

    expect(missingAccountType.body).toMatchObject({
      kind: 'action_options',
      message: 'Which account type should I use?',
      stepProgress: { current: 1, total: 2 },
    });
    expect(missingAccountType.body.options).toHaveLength(3);
    expect(missingAccountType.body.remainingSteps).toHaveLength(1);
    await postConfirm(missingAccountType.body.options[0].proposalId).expect(200);

    const step2AskAmount = await postMessages({
      timeZone,
      queuedStep: missingAccountType.body.remainingSteps[0],
      remainingSteps: [],
      stepProgress: { current: 2, total: 2 },
    }).expect(200);

    expect(step2AskAmount.body).toMatchObject({
      kind: 'clarification',
      field: 'amountCents',
      stepProgress: { current: 2, total: 2 },
      remainingSteps: [],
    });

    extract.mockResolvedValueOnce({
      scope: 'single',
      kind: 'create_expense',
      amountCents: 3500,
      categoryName: null,
    });
    const step2AskCategory = await postMessages({
      timeZone,
      message: 'R$ 35,00',
      draft: step2AskAmount.body.draft,
      missingField: 'amountCents',
      remainingSteps: [],
      stepProgress: { current: 2, total: 2 },
    }).expect(200);

    expect(step2AskCategory.body).toMatchObject({
      kind: 'clarification',
      field: 'categoryName',
      stepProgress: { current: 2, total: 2 },
      remainingSteps: [],
    });

    const foodOption = step2AskCategory.body.options.find((opt: { name: string }) => opt.name === 'Food');
    expect(foodOption).toBeDefined();

    const step2Proposal = await postMessages({
      timeZone,
      draft: { ...step2AskCategory.body.draft, categoryId: foodOption.id },
      remainingSteps: [],
      stepProgress: { current: 2, total: 2 },
    }).expect(200);

    expect(step2Proposal.body).toMatchObject({
      kind: 'proposal',
      action: 'CREATE_EXPENSE',
      stepProgress: { current: 2, total: 2 },
      preview: { name: 'Almoço', amountCents: 3500, account: 'Reserva', category: 'Food' },
    });

    await postConfirm(step2Proposal.body.proposalId).expect(200);
    const createdAccount = await prisma.bankAccount.findFirstOrThrow({ where: { userId, name: 'Reserva' } });
    expect(createdAccount).toMatchObject({ type: 'CHECKING', color: '#40C057', initialBalance: 500 });
    expect(await prisma.transaction.findMany({ where: { userId } })).toEqual([
      expect.objectContaining({ name: 'Almoço', value: 35, bankAccountId: createdAccount.id }),
    ]);
  });

  it('rejects messages with more than five actions', async () => {
    const sixSteps = Array.from({ length: 6 }, (_, index) => ({
      kind: 'get_balance',
      clause: `saldo ${index + 1}`,
    }));
    extract.mockResolvedValueOnce({
      scope: 'multiple',
      kind: 'get_balance',
      steps: sixSteps,
    });

    const res = await postMessages({
      timeZone,
      message: 'Mostre saldo 1, saldo 2, saldo 3, saldo 4, saldo 5 e saldo 6.',
    }).expect(200);

    expect(res.body.kind).toBe('notice');
    expect(res.body.message).toMatch(/at most 5 actions/);
    expect(await prisma.expenseChatProposal.count({ where: { userId } })).toBe(0);
  });

  it('rejects batches containing unsupported or auth-transition steps', async () => {
    await prisma.bankAccount.create({
      data: { userId, name: 'Carteira', type: 'CASH', color: '#40C057', initialBalance: 100 },
    });

    for (const disallowedKind of ['unsupported', 'sign_out', 'sign_in', 'register'] as const) {
      extract.mockResolvedValueOnce({
        scope: 'multiple',
        kind: 'create_expense',
        steps: [
          {
            kind: 'create_expense',
            clause: 'Gastei R$ 20 no café hoje na Carteira, categoria Alimentação',
            name: 'Café',
            amountCents: 2000,
            dateText: 'hoje',
            accountName: 'Carteira',
            categoryName: 'Alimentação',
          },
          {
            kind: disallowedKind,
            clause: 'segunda ação inválida',
          },
        ],
      });

      const res = await postMessages({
        timeZone,
        message: 'Gastei R$ 20 no café hoje na Carteira, categoria Alimentação e segunda ação inválida.',
      }).expect(200);

      expect(res.body.kind).toBe('unsupported');
      expect(await prisma.expenseChatProposal.count({ where: { userId } })).toBe(0);
    }

    extract.mockResolvedValueOnce({
      scope: 'multiple',
      kind: 'create_expense',
      steps: [
        {
          kind: 'create_expense',
          clause: 'Gastei R$ 20 no café hoje na Carteira, categoria Alimentação',
          name: 'Café',
          amountCents: 2000,
          dateText: 'hoje',
          accountName: 'Carteira',
          categoryName: 'Alimentação',
        },
        { kind: 'create_expense', clause: 'registre 20 USD de almoço', amountCents: 2000 },
      ],
    });
    const foreignCurrency = await postMessages({
      timeZone,
      message: 'Gastei R$ 20 no café hoje na Carteira, categoria Alimentação e registre 20 USD de almoço.',
    }).expect(200);
    expect(foreignCurrency.body.kind).toBe('unsupported');
    expect(await prisma.expenseChatProposal.count({ where: { userId } })).toBe(0);

    extract.mockResolvedValueOnce({
      scope: 'multiple',
      kind: 'create_expense',
      name: 'Café',
      amountCents: 2000,
    });
    const fragmentRes = await postMessages({
      timeZone,
      message: 'Gastei R$ 20 no café e R$ 30 no almoço.',
    }).expect(200);
    expect(fragmentRes.body.kind).toBe('unsupported');
    expect(await prisma.expenseChatProposal.count({ where: { userId } })).toBe(0);
  });

  it('resumes queuedStep without consuming LLM quota or calling the extractor', async () => {
    await prisma.bankAccount.create({
      data: { userId, name: 'Carteira', type: 'CASH', color: '#40C057', initialBalance: 500 },
    });

    extract.mockResolvedValue({ scope: 'single', kind: 'get_balance' });
    for (let i = 0; i < 10; i += 1) {
      await postMessages({ timeZone, message: `Qual meu saldo ${i}?` }).expect(200);
    }
    await postMessages({ timeZone, message: 'Décima primeira mensagem bloqueada' }).expect(429);

    extract.mockClear();
    const resumed = await postMessages({
      timeZone,
      queuedStep: {
        kind: 'create_expense',
        name: 'Café',
        amountCents: 1500,
        dateText: '2026-12-10',
        accountName: 'Carteira',
        categoryName: 'Food',
      },
      remainingSteps: [],
      stepProgress: { current: 2, total: 2 },
    }).expect(200);

    expect(extract).not.toHaveBeenCalled();
    expect(resumed.body).toMatchObject({
      kind: 'proposal',
      action: 'CREATE_EXPENSE',
      stepProgress: { current: 2, total: 2 },
      preview: { name: 'Café', amountCents: 1500, account: 'Carteira', category: 'Food' },
    });
  });

  it('validates queuedStep boundaries, authentication, and model availability', async () => {
    await postMessages({
      timeZone,
      queuedStep: { kind: 'get_balance' },
      stepProgress: { current: 2, total: 2 },
    }, null).expect(401);

    const tooManyRemaining = Array.from({ length: 6 }, () => ({ kind: 'get_balance' }));
    await postMessages({
      timeZone,
      queuedStep: { kind: 'get_balance' },
      remainingSteps: tooManyRemaining,
      stepProgress: { current: 1, total: 5 },
    }).expect(400);

    await postMessages({
      timeZone,
      queuedStep: { kind: 'get_balance' },
      remainingSteps: [],
      stepProgress: { current: 3, total: 2 },
    }).expect(400);

    await postMessages({
      timeZone,
      queuedStep: { kind: 'invalid_action_kind' },
      remainingSteps: [],
      stepProgress: { current: 2, total: 2 },
    }).expect(400);

    extract.mockRejectedValueOnce(new Error('Local model timed out'));
    await postMessages({
      timeZone,
      message: 'Crie uma conta PicPay e mostre meu saldo.',
    }).expect(503);
  });

  it('extracts multi-step plans across ollama and gemini adapters', async () => {
    await prisma.bankAccount.create({
      data: { userId, name: 'Carteira', type: 'CASH', color: '#40C057', initialBalance: 250 },
    });

    const twoStepPayload = {
      scope: 'multiple',
      kind: 'get_balance',
      name: null,
      amountCents: null,
      dateText: null,
      accountName: null,
      categoryName: null,
      transactionType: null,
      accountType: null,
      color: null,
      openingCents: null,
      targetName: null,
      targetAccount: null,
      targetDate: null,
      targetAmountCents: null,
      endDate: null,
      steps: [
        {
          kind: 'get_balance',
          clause: 'Mostre meu saldo',
          name: null,
          amountCents: null,
          dateText: null,
          accountName: null,
          categoryName: null,
          transactionType: null,
          accountType: null,
          color: null,
          openingCents: null,
          targetName: null,
          targetAccount: null,
          targetDate: null,
          targetAmountCents: null,
          endDate: null,
        },
        {
          kind: 'create_expense',
          clause: 'gastei R$ 25 no lanche hoje na Carteira, categoria Alimentação',
          name: 'Lanche',
          amountCents: 2500,
          dateText: 'hoje',
          accountName: 'Carteira',
          categoryName: 'Alimentação',
          transactionType: null,
          accountType: null,
          color: null,
          openingCents: null,
          targetName: null,
          targetAccount: null,
          targetDate: null,
          targetAmountCents: null,
          endDate: null,
        },
      ],
    };

    const capturedSchemas: Array<Record<string, unknown>> = [];
    const fetchMock = vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      const isLocal = String(url).includes('127.0.0.1');
      capturedSchemas.push(isLocal ? body.format : body.generationConfig.responseJsonSchema);
      const text = JSON.stringify(twoStepPayload);
      return isLocal
        ? Response.json({ message: { content: text } })
        : Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
    });

    const originalEnv = { ...process.env };
    const chatService = app.get(TransactionChatService) as unknown as { extractor: unknown };
    const savedExtractor = chatService.extractor;

    try {
      for (const providerKind of ['ollama', 'gemini'] as const) {
        process.env.EXPENSE_CHAT_LLM_PROVIDER = providerKind;
        process.env.EXPENSE_CHAT_LLM_MODEL = providerKind === 'ollama' ? 'fincheck-qwen' : 'gemini-2.5-flash';
        process.env.EXPENSE_CHAT_OLLAMA_URL = 'http://127.0.0.1:11434';
        process.env.EXPENSE_CHAT_GEMINI_API_KEY = 'test-gemini-key';
        chatService.extractor = configuredExpenseExtractor();

        const res = await postMessages({
          timeZone,
          message: 'Mostre meu saldo e gastei R$ 25 no lanche hoje na Carteira, categoria Alimentação.',
        }).expect(200);

        expect(res.body).toMatchObject({
          kind: 'result',
          stepProgress: { current: 1, total: 2 },
        });
        expect(res.body.remainingSteps).toHaveLength(1);
        expect(res.body.remainingSteps[0]).toMatchObject({
          kind: 'create_expense',
          name: 'Lanche',
          amountCents: 2500,
          accountName: 'Carteira',
        });
      }

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(capturedSchemas).toHaveLength(2);
      for (const schema of capturedSchemas) {
        expect(schema.properties).toHaveProperty('steps');
      }
    } finally {
      chatService.extractor = savedExtractor;
      process.env = originalEnv;
    }
  });
});
