import './evals/env-bootstrap';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from 'src/app.module';
import { configureApp } from 'src/app.setup';
import { PrismaService } from 'src/shared/database/prisma.service';
import { AnalyticsService } from '../analytics/analytics.service';
import { CopilotInsightsService } from './copilot-insights.service';
import { ExpenseIntentExtractor } from './expense-intent';
import { TransactionChatService } from './transaction-chat.service';

describe('Copilot proactive insights (S3)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  let insightsService: CopilotInsightsService;
  let analyticsService: AnalyticsService;
  let chatService: TransactionChatService;
  let extractMock: ReturnType<typeof vi.fn>;
  const createdUserIds: string[] = [];

  async function createUser(prefix: string) {
    const user = await prisma.user.create({
      data: {
        name: `User ${prefix}`,
        email: `${prefix}-${crypto.randomUUID()}@example.test`,
        password: 'hashed-password',
        emailVerifiedAt: new Date(),
      },
    });
    createdUserIds.push(user.id);
    const token = await jwt.signAsync({
      sub: user.id,
      tokenVersion: user.tokenVersion,
      authTime: Math.floor(Date.now() / 1000),
    });
    const account = await prisma.bankAccount.create({
      data: {
        userId: user.id,
        name: 'Carteira',
        initialBalance: 1000,
        type: 'CASH',
        color: '#40C057',
      },
    });
    return { user, token, account };
  }

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'fincheck-test-secret';
    extractMock = vi.fn().mockResolvedValue({
      scope: 'single',
      kind: 'get_balance',
      steps: null,
    });

    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ExpenseIntentExtractor)
      .useValue({ extract: (...args: unknown[]) => extractMock(...args) })
      .compile();

    app = mod.createNestApplication();
    configureApp(app);
    await app.init();

    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
    insightsService = app.get(CopilotInsightsService);
    analyticsService = app.get(AnalyticsService);
    chatService = app.get(TransactionChatService);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    chatService.resetRateLimits();
    extractMock.mockReset();
    extractMock.mockResolvedValue({
      scope: 'single',
      kind: 'get_balance',
      steps: null,
    });
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      createdUserIds.length = 0;
    }
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  it('matches budget statuses (C18)', async () => {
    const a = await createUser('c18-a');
    const now = new Date('2026-12-15T12:00:00.000Z');
    const catA = await prisma.category.create({
      data: {
        id: '00000000-0000-4000-8000-000000000001',
        userId: a.user.id,
        name: 'Food',
        icon: 'food',
        type: 'OUTCOME',
      },
    });
    const catB = await prisma.category.create({
      data: {
        id: '00000000-0000-4000-8000-000000000002',
        userId: a.user.id,
        name: 'Transport',
        icon: 'transport',
        type: 'OUTCOME',
      },
    });
    await prisma.categoryBudget.create({
      data: { userId: a.user.id, categoryId: catA.id, monthlyLimit: 100 },
    });

    const tx = await prisma.transaction.create({
      data: {
        userId: a.user.id,
        bankAccountId: a.account.id,
        categoryId: catA.id,
        name: 'Meal',
        value: 79.9,
        date: now,
        type: 'OUTCOME',
      },
    });

    // 79.90 -> absent
    let res = await insightsService.getInsights(a.user.id, 'UTC', now);
    expect(res.items.find(c => c.kind === 'budget')).toBeUndefined();

    // 79.99 -> matches Analytics rounded status (roundPercent(79.99) = 80 -> warning)
    await prisma.transaction.update({ where: { id: tx.id }, data: { value: 79.99 } });
    const summary7999 = await analyticsService.getSummary(a.user.id, { months: 2, timeZone: 'UTC' }, now);
    res = await insightsService.getInsights(a.user.id, 'UTC', now);
    const card7999 = res.items.find(c => c.kind === 'budget');
    expect(card7999?.kind === 'budget' ? card7999.status : undefined).toBe(summary7999.budgets[0].status);

    // 80 -> warning
    await prisma.transaction.update({ where: { id: tx.id }, data: { value: 80 } });
    res = await insightsService.getInsights(a.user.id, 'UTC', now);
    expect(res.items.find(c => c.kind === 'budget')).toMatchObject({
      kind: 'budget',
      status: 'warning',
      spent: 80,
      monthlyLimit: 100,
      utilizationPercent: 80,
    });

    // 99.90 -> warning
    await prisma.transaction.update({ where: { id: tx.id }, data: { value: 99.9 } });
    res = await insightsService.getInsights(a.user.id, 'UTC', now);
    const card9990 = res.items.find(c => c.kind === 'budget');
    expect(card9990?.kind === 'budget' ? card9990.status : undefined).toBe('warning');

    // 100 -> exceeded; tie-break by smallest UUID
    await prisma.transaction.update({ where: { id: tx.id }, data: { value: 100 } });
    await prisma.categoryBudget.create({
      data: { userId: a.user.id, categoryId: catB.id, monthlyLimit: 100 },
    });
    await prisma.transaction.create({
      data: {
        userId: a.user.id,
        bankAccountId: a.account.id,
        categoryId: catB.id,
        name: 'Bus',
        value: 100,
        date: now,
        type: 'OUTCOME',
      },
    });
    res = await insightsService.getInsights(a.user.id, 'UTC', now);
    expect(res.items.filter(c => c.kind === 'budget')).toHaveLength(1);
    expect(res.items.find(c => c.kind === 'budget')).toMatchObject({
      kind: 'budget',
      categoryId: catA.id,
      status: 'exceeded',
    });

    // HTTP GET -> 200 with zero extractor calls
    const httpRes = await request(app.getHttpServer())
      .get('/transaction-chat/insights?timeZone=UTC')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(200);
    expect(httpRes.headers['cache-control']).toContain('no-store');
    expect(Array.isArray(httpRes.body.items)).toBe(true);
    expect(extractMock).not.toHaveBeenCalled();
  });

  it('uses local monthly buckets (C19)', async () => {
    const a = await createUser('c19-a');
    const b = await createUser('c19-b');
    const now = new Date('2027-01-01T01:00:00.000Z'); // Dec 31 2026 22:00 in Sao Paulo; Jan 1 2027 in UTC

    // Previous month (Nov 2026): 100
    await prisma.transaction.create({
      data: {
        userId: a.user.id,
        bankAccountId: a.account.id,
        name: 'Nov spend',
        value: 100,
        date: new Date('2026-11-15T15:00:00.000Z'),
        type: 'OUTCOME',
      },
    });
    // Current month in Sao Paulo (Dec 2026): 119.99 -> no spike
    const decTx = await prisma.transaction.create({
      data: {
        userId: a.user.id,
        bankAccountId: a.account.id,
        name: 'Dec spend',
        value: 119.99,
        date: new Date('2026-12-15T15:00:00.000Z'),
        type: 'OUTCOME',
      },
    });
    // B activity never changes A
    await prisma.transaction.create({
      data: {
        userId: b.user.id,
        bankAccountId: b.account.id,
        name: 'B huge spend',
        value: 5000,
        date: new Date('2026-12-15T15:00:00.000Z'),
        type: 'OUTCOME',
      },
    });

    let sp = await insightsService.getInsights(a.user.id, 'America/Sao_Paulo', now);
    expect(sp.items.find(c => c.kind === 'spike')).toBeUndefined();

    // Update to 120 -> 20% spike for 2026-12 vs 2026-11 in Sao Paulo
    await prisma.transaction.update({ where: { id: decTx.id }, data: { value: 120 } });
    sp = await insightsService.getInsights(a.user.id, 'America/Sao_Paulo', now);
    expect(sp.items.find(c => c.kind === 'spike')).toEqual({
      kind: 'spike',
      month: '2026-12',
      previousMonth: '2026-11',
      timeZone: 'America/Sao_Paulo',
      currentOutcome: 120,
      previousOutcome: 100,
      increasePercent: 20,
    });

    // UTC compares Jan 2027 (0) with Dec 2026 (120) -> no spike
    const utc = await insightsService.getInsights(a.user.id, 'UTC', now);
    expect(utc.items.find(c => c.kind === 'spike')).toBeUndefined();
  });

  it('ranks focus spend only (C20)', async () => {
    const a = await createUser('c20-a');
    const now = new Date('2026-12-15T12:00:00.000Z');
    const budgetedCat = await prisma.category.create({
      data: { userId: a.user.id, name: 'Food', icon: 'food', type: 'OUTCOME' },
    });
    const unbudgetedCat = await prisma.category.create({
      data: { userId: a.user.id, name: 'Travel', icon: 'travel', type: 'OUTCOME' },
    });
    await prisma.categoryBudget.create({
      data: { userId: a.user.id, categoryId: budgetedCat.id, monthlyLimit: 200 },
    });

    // Huge previous-month spend in budgetedCat cannot win focus month
    await prisma.transaction.create({
      data: {
        userId: a.user.id,
        bankAccountId: a.account.id,
        categoryId: budgetedCat.id,
        name: 'Prev food',
        value: 500,
        date: new Date('2026-11-10T12:00:00.000Z'),
        type: 'OUTCOME',
      },
    });
    // Focus month: unbudgetedCat (300) > budgetedCat (180), also triggers budget warning (90%) and spike (480 vs 500 -> no spike, let's add 150 more to trigger spike: 630 vs 500 = +26%)
    await prisma.transaction.create({
      data: {
        userId: a.user.id,
        bankAccountId: a.account.id,
        categoryId: budgetedCat.id,
        name: 'Focus food',
        value: 180,
        date: now,
        type: 'OUTCOME',
      },
    });
    const unbudgetedTx = await prisma.transaction.create({
      data: {
        userId: a.user.id,
        bankAccountId: a.account.id,
        categoryId: unbudgetedCat.id,
        name: 'Flight',
        value: 450,
        date: now,
        type: 'OUTCOME',
      },
    });

    const res = await insightsService.getInsights(a.user.id, 'UTC', now);
    expect(res.items.map(c => c.kind)).toEqual(['budget', 'spike', 'unbudgeted']);
    expect(res.items[2]).toMatchObject({
      kind: 'unbudgeted',
      categoryId: unbudgetedCat.id,
      total: 450,
    });

    // If budgetedCat becomes the focus-month leader -> no unbudgeted card (no runner-up substitution!)
    await prisma.transaction.update({ where: { id: unbudgetedTx.id }, data: { value: 100 } });
    const res2 = await insightsService.getInsights(a.user.id, 'UTC', now);
    expect(res2.items.find(c => c.kind === 'unbudgeted')).toBeUndefined();
  });

  it('degrades independently (C21)', async () => {
    const a = await createUser('c21-a');
    const session = await prisma.chatSession.create({
      data: { userId: a.user.id, revision: 0 },
    });

    // No activity -> 200 empty array
    const empty = await request(app.getHttpServer())
      .get('/transaction-chat/insights?timeZone=UTC')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(200);
    expect(empty.body).toEqual({ items: [] });

    // Analytics failure -> sanitized GET 503, stream omits insight frame and still ends in done
    vi.spyOn(analyticsService, 'getSummary').mockRejectedValue(
      new Error('db_secret_connection_error'),
    );

    const failedGet = await request(app.getHttpServer())
      .get('/transaction-chat/insights?timeZone=UTC')
      .set('Authorization', `Bearer ${a.token}`)
      .expect(503);
    expect(JSON.stringify(failedGet.body)).not.toContain('db_secret_connection_error');

    const streamRes = await request(app.getHttpServer())
      .post('/transaction-chat/stream')
      .set('Authorization', `Bearer ${a.token}`)
      .send({
        sessionId: session.id,
        expectedRevision: 0,
        message: 'Qual meu saldo?',
        timeZone: 'UTC',
      })
      .expect(200);
    expect(streamRes.text).toContain('event: delta');
    expect(streamRes.text).not.toContain('event: insight');
    expect(streamRes.text).toContain('event: done');
  });
});
