import { BadRequestException, ForbiddenException, NotFoundException, ValidationPipe } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import type { JwtService } from '@nestjs/jwt';
import type { PrismaClient, TransactionType } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from 'src/shared/database/prisma.service';
import type { AuditLogService } from '../audit-log/audit-log.service';
import {
  AnalyticsService,
  classifyBudgetStatus,
  computeSavingsRate,
  resolveAnalyticsWindow,
} from './analytics.service';
import { BudgetsService } from './budgets.service';
import { AnalyticsSummaryQueryDto } from './dto/analytics-query.dto';
import { UpsertBudgetDto } from './dto/upsert-budget.dto';
import {
  buildDemoTransactions,
  DEMO_ACCOUNTS,
  DEMO_BUDGETS,
  seedDemoForUser,
} from '../../../prisma/seed-demo';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const CAT_FOOD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CAT_GROCERIES = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CAT_HOME = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CAT_SALARY = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

describe('PR 2.1 — Analytics, Budgets & 12-Month Idempotent Seed', () => {
  describe('AnalyticsService', () => {
    it('aggregates 12-month rolling cashflow with zero-filled months, category percentages, and budget alert thresholds', async () => {
      const now = new Date('2026-12-15T12:00:00.000Z');
      const queryRaw = vi
        .fn()
        // Query 1: monthly cashflow
        .mockResolvedValueOnce([
          { year: 2026, month: 1, income: 7500, outcome: 4000 },
          { year: 2026, month: 11, income: 8200, outcome: 4100 },
          { year: 2026, month: 12, income: 9000, outcome: 5000 },
        ])
        // Query 2: category breakdown (period + focus month)
        .mockResolvedValueOnce([
          {
            category_id: CAT_HOME,
            category_name: 'Casa',
            category_icon: 'home',
            period_total: 8000,
            focus_total: 1500, // 1500 / 2600 = 57.7% -> ok
            tx_count: 12,
          },
          {
            category_id: CAT_GROCERIES,
            category_name: 'Groceries',
            category_icon: 'grocery',
            period_total: 3000,
            focus_total: 900, // 900 / 1000 = 90.0% -> warning
            tx_count: 10,
          },
          {
            category_id: CAT_FOOD,
            category_name: 'Food',
            category_icon: 'food',
            period_total: 1500,
            focus_total: 650, // 650 / 500 = 130.0% -> exceeded
            tx_count: 8,
          },
          {
            category_id: null,
            category_name: null,
            category_icon: null,
            period_total: 600,
            focus_total: 100,
            tx_count: 2,
          },
        ]);

      const budgetFindMany = vi.fn().mockResolvedValueOnce([
        {
          id: 'b-home',
          userId: USER_A,
          categoryId: CAT_HOME,
          monthlyLimit: 2600,
          category: { id: CAT_HOME, name: 'Casa', icon: 'home', type: 'OUTCOME' },
        },
        {
          id: 'b-groceries',
          userId: USER_A,
          categoryId: CAT_GROCERIES,
          monthlyLimit: 1000,
          category: { id: CAT_GROCERIES, name: 'Groceries', icon: 'grocery', type: 'OUTCOME' },
        },
        {
          id: 'b-food',
          userId: USER_A,
          categoryId: CAT_FOOD,
          monthlyLimit: 500,
          category: { id: CAT_FOOD, name: 'Food', icon: 'food', type: 'OUTCOME' },
        },
      ]);

      const prisma = {
        $queryRaw: queryRaw,
        categoryBudget: { findMany: budgetFindMany },
      } as unknown as PrismaService;

      const service = new AnalyticsService(prisma);
      const summary = await service.getSummary(USER_A, { months: 12, timeZone: 'UTC' }, now);

      expect(queryRaw).toHaveBeenCalledTimes(2);
      expect(budgetFindMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: USER_A } }),
      );

      // Strictly parameterized SQL containing userId binding
      const firstSql = queryRaw.mock.calls[0][0] as { values: unknown[] };
      const secondSql = queryRaw.mock.calls[1][0] as { values: unknown[] };
      expect(firstSql.values).toContain(USER_A);
      expect(secondSql.values).toContain(USER_A);

      // 12 months zero-filled from 2026-01 to 2026-12
      expect(summary.monthlyCashflow).toHaveLength(12);
      expect(summary.monthlyCashflow[0]).toMatchObject({
        year: 2026,
        month: 0,
        label: '2026-01',
        income: 7500,
        outcome: 4000,
        net: 3500,
      });
      expect(summary.monthlyCashflow[5]).toMatchObject({
        year: 2026,
        month: 5,
        label: '2026-06',
        income: 0,
        outcome: 0,
        net: 0,
        savingsRate: 0,
      });
      expect(summary.monthlyCashflow[11]).toMatchObject({
        year: 2026,
        month: 11,
        label: '2026-12',
        income: 9000,
        outcome: 5000,
        net: 4000,
      });

      // Period totals
      expect(summary.totals.income).toBe(24700);
      expect(summary.totals.outcome).toBe(13100);
      expect(summary.totals.net).toBe(11600);
      expect(summary.totals.savingsRate).toBe(47);

      // Category breakdown percentages & legacy name normalization ("Casa" -> "Home")
      expect(summary.categoryBreakdown).toHaveLength(4);
      expect(summary.categoryBreakdown[0]).toMatchObject({
        categoryId: CAT_HOME,
        categoryName: 'Home',
        total: 8000,
        percentage: 61.1,
        transactionCount: 12,
      });
      expect(summary.categoryBreakdown[3]).toMatchObject({
        categoryId: null,
        categoryName: 'Uncategorized',
        total: 600,
      });

      // Budgets ordered by utilizationPercent DESC with exact thresholds
      expect(summary.budgets.map(b => [b.categoryName, b.utilizationPercent, b.status])).toEqual([
        ['Food', 130, 'exceeded'],
        ['Groceries', 90, 'warning'],
        ['Home', 57.7, 'ok'],
      ]);
      expect(summary.budgets[0].remaining).toBe(-150);
      expect(summary.alerts).toEqual({ warningCount: 1, exceededCount: 1 });
    });

    it('resolves calendar year mode and boundary alert thresholds accurately', () => {
      const now = new Date('2026-06-15T12:00:00.000Z');
      const winPastYear = resolveAnalyticsWindow({ year: 2025, timeZone: 'UTC' }, now);
      expect(winPastYear.mode).toBe('year');
      expect(winPastYear.buckets).toHaveLength(12);
      expect(winPastYear.buckets[0]).toEqual({ year: 2025, month: 0 });
      expect(winPastYear.buckets[11]).toEqual({ year: 2025, month: 11 });
      expect(winPastYear.focusYear).toBe(2025);
      expect(winPastYear.focusMonth).toBe(11);

      const winCurrentYear = resolveAnalyticsWindow({ year: 2026, timeZone: 'UTC' }, now);
      expect(winCurrentYear.focusYear).toBe(2026);
      expect(winCurrentYear.focusMonth).toBe(5);

      expect(classifyBudgetStatus(79.9)).toBe('ok');
      expect(classifyBudgetStatus(80)).toBe('warning');
      expect(classifyBudgetStatus(99.9)).toBe('warning');
      expect(classifyBudgetStatus(100)).toBe('exceeded');
      expect(computeSavingsRate(0, -100)).toBe(0);
      expect(computeSavingsRate(1000, 250)).toBe(25);
    });
  });

  describe('BudgetsService', () => {
    function makeMocks() {
      const prisma = {
        category: { findFirst: vi.fn() },
        categoryBudget: {
          findMany: vi.fn(),
          findFirst: vi.fn(),
          upsert: vi.fn(),
          deleteMany: vi.fn(),
        },
      };
      const auditLog = { record: vi.fn().mockResolvedValue(undefined) };
      const service = new BudgetsService(
        prisma as unknown as PrismaService,
        auditLog as unknown as AuditLogService,
      );
      return { prisma, auditLog, service };
    }

    it('upserts an OUTCOME category budget and records BUDGET_UPSERTED audit log', async () => {
      const { prisma, auditLog, service } = makeMocks();
      prisma.category.findFirst.mockResolvedValueOnce({
        id: CAT_FOOD,
        name: 'Alimentação',
        icon: 'food',
        type: 'OUTCOME',
      });
      prisma.categoryBudget.upsert.mockResolvedValueOnce({
        id: 'budget-1',
        userId: USER_A,
        categoryId: CAT_FOOD,
        monthlyLimit: 600,
        category: { id: CAT_FOOD, name: 'Alimentação', icon: 'food', type: 'OUTCOME' },
      });

      const saved = await service.upsert(USER_A, CAT_FOOD, { monthlyLimit: 600 });

      expect(saved).toMatchObject({
        id: 'budget-1',
        categoryId: CAT_FOOD,
        monthlyLimit: 600,
        category: { id: CAT_FOOD, name: 'Food', icon: 'food', type: 'OUTCOME' },
      });
      expect(auditLog.record).toHaveBeenCalledWith({
        userId: USER_A,
        action: 'BUDGET_UPSERTED',
        outcome: 'SUCCESS',
        resourceType: 'category_budget',
        resourceId: 'budget-1',
      });
    });

    it('rejects INCOME categories with 400 and unowned categories with 404 (caller isolation)', async () => {
      const { prisma, service } = makeMocks();

      prisma.category.findFirst.mockResolvedValueOnce({
        id: CAT_SALARY,
        name: 'Salary',
        icon: 'salary',
        type: 'INCOME',
      });
      await expect(service.upsert(USER_A, CAT_SALARY, { monthlyLimit: 500 })).rejects.toThrow(
        BadRequestException,
      );

      prisma.category.findFirst.mockResolvedValueOnce(null);
      await expect(service.upsert(USER_B, CAT_FOOD, { monthlyLimit: 500 })).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.category.findFirst).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: { id: CAT_FOOD, userId: USER_B } }),
      );
    });

    it('deletes caller-owned budget and records BUDGET_DELETED, or throws 404 if missing', async () => {
      const { prisma, auditLog, service } = makeMocks();

      prisma.categoryBudget.findFirst.mockResolvedValueOnce({ id: 'budget-1' });
      prisma.categoryBudget.deleteMany.mockResolvedValueOnce({ count: 1 });
      await service.remove(USER_A, CAT_FOOD);
      expect(auditLog.record).toHaveBeenCalledWith({
        userId: USER_A,
        action: 'BUDGET_DELETED',
        outcome: 'SUCCESS',
        resourceType: 'category_budget',
        resourceId: 'budget-1',
      });

      prisma.categoryBudget.findFirst.mockResolvedValueOnce(null);
      await expect(service.remove(USER_B, CAT_FOOD)).rejects.toThrow(NotFoundException);
    });
  });

  describe('DTO validation and grace period read-only invariant', () => {
    it('validates AnalyticsSummaryQueryDto and UpsertBudgetDto bounds strictly', async () => {
      const validQuery = plainToInstance(AnalyticsSummaryQueryDto, {
        months: '12',
        timeZone: 'America/Sao_Paulo',
      });
      expect(await validate(validQuery)).toHaveLength(0);

      const badQuery = plainToInstance(AnalyticsSummaryQueryDto, {
        months: '99',
        year: '1999',
        timeZone: 'Not/A_Zone',
      });
      const queryErrors = await validate(badQuery);
      expect(queryErrors.map(e => e.property).sort()).toEqual(['months', 'timeZone', 'year']);

      const badBudget = plainToInstance(UpsertBudgetDto, { monthlyLimit: -50 });
      expect((await validate(badBudget)).length).toBeGreaterThan(0);

      const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
      await expect(
        pipe.transform({ monthlyLimit: 0 }, { type: 'body', metatype: UpsertBudgetDto }),
      ).rejects.toThrow(BadRequestException);
    });

    it('permits GET /analytics/summary and GET /budgets during 30-day deletion grace period but blocks PUT/DELETE /budgets', async () => {
      process.env.JWT_SECRET = process.env.JWT_SECRET || 'fincheck-analytics-test-secret';
      const { AuthGuard } = await import('../auth/auth.guard');
      const futurePurge = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
      const reflector = { getAllAndOverride: vi.fn().mockReturnValue(false) } as unknown as Reflector;
      const jwtService = {
        verifyAsync: vi.fn().mockResolvedValue({
          sub: USER_A,
          tv: 0,
          iat: Math.floor(Date.now() / 1000),
        }),
      } as unknown as JwtService;
      const prisma = {
        user: {
          findUnique: vi.fn().mockResolvedValue({
            role: 'USER',
            tokenVersion: 0,
            passwordChangedAt: null,
            deletedAt: new Date(Date.now() - 1000),
            scheduledPurgeAt: futurePurge,
          }),
        },
      } as unknown as PrismaService;

      const guard = new AuthGuard(jwtService, reflector, prisma);

      const makeContext = (method: string, url: string) =>
        ({
          getHandler: () => () => undefined,
          getClass: () => class {},
          switchToHttp: () => ({
            getRequest: () => ({
              method,
              url,
              headers: { authorization: 'Bearer valid-token' },
            }),
          }),
        }) as unknown as ExecutionContext;

      await expect(guard.canActivate(makeContext('GET', '/analytics/summary'))).resolves.toBe(true);
      await expect(guard.canActivate(makeContext('GET', '/budgets'))).resolves.toBe(true);
      await expect(guard.canActivate(makeContext('PUT', `/budgets/${CAT_FOOD}`))).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        guard.canActivate(makeContext('DELETE', `/budgets/${CAT_FOOD}`)),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('seedDemoForUser (12-month idempotency)', () => {
    it('seeds 12 full months of transactions, accounts, budgets, and emailVerifiedAt once and creates 0 duplicates on re-run', async () => {
      const now = new Date('2026-12-20T12:00:00.000Z');
      let idSeq = 1;
      const nextId = (prefix: string) => `${prefix}-${idSeq++}`;

      const state = {
        user: {
          id: USER_A,
          email: 'demo@fincheck.dev',
          name: 'Demo User',
          deletedAt: null as Date | null,
          emailVerifiedAt: null as Date | null,
        },
        categories: [] as Array<{ id: string; userId: string; name: string; icon: string; type: TransactionType }>,
        accounts: [] as Array<{ id: string; userId: string; name: string; type: string; initialBalance: number; color: string }>,
        transactions: [] as Array<{ id: string; userId: string; bankAccountId: string; categoryId: string; name: string; value: number; type: TransactionType; date: Date }>,
        budgets: [] as Array<{ id: string; userId: string; categoryId: string; monthlyLimit: number }>,
      };

      const fakePrisma = {
        user: {
          findUnique: vi.fn(async ({ where }: { where: { email: string } }) =>
            where.email === state.user.email ? { ...state.user } : null,
          ),
          update: vi.fn(async ({ data }: { data: { emailVerifiedAt: Date } }) => {
            state.user.emailVerifiedAt = data.emailVerifiedAt;
            return { ...state.user };
          }),
        },
        category: {
          findMany: vi.fn(async () => state.categories.map(c => ({ ...c }))),
          create: vi.fn(async ({ data }: { data: { userId: string; name: string; icon: string; type: TransactionType } }) => {
            const created = { id: nextId('cat'), ...data };
            state.categories.push(created);
            return { id: created.id };
          }),
        },
        bankAccount: {
          findMany: vi.fn(async () => state.accounts.map(a => ({ ...a }))),
          create: vi.fn(async ({ data }: { data: { userId: string; name: string; type: string; initialBalance: number; color: string } }) => {
            const created = { id: nextId('acc'), ...data };
            state.accounts.push(created);
            return { id: created.id };
          }),
        },
        transaction: {
          findMany: vi.fn(async () => state.transactions.map(t => ({ ...t }))),
          create: vi.fn(async ({ data }: { data: { userId: string; bankAccountId: string; categoryId: string; name: string; value: number; type: TransactionType; date: Date } }) => {
            const created = { id: nextId('tx'), ...data };
            state.transactions.push(created);
            return created;
          }),
        },
        categoryBudget: {
          findMany: vi.fn(async () => state.budgets.map(b => ({ ...b }))),
          create: vi.fn(async ({ data }: { data: { userId: string; categoryId: string; monthlyLimit: number } }) => {
            const created = { id: nextId('bud'), ...data };
            state.budgets.push(created);
            return created;
          }),
        },
      } as unknown as PrismaClient;

      const expectedTxCount = buildDemoTransactions(now).length;

      const first = await seedDemoForUser(fakePrisma, '  DEMO@fincheck.dev ', now);
      expect(first.emailVerified).toBe(true);
      expect(state.user.emailVerifiedAt).toEqual(now);
      expect(first.accountsCreated).toBe(DEMO_ACCOUNTS.length);
      expect(first.transactionsCreated).toBe(expectedTxCount);
      expect(first.budgetsCreated).toBe(DEMO_BUDGETS.length);

      // Verify transactions span all 12 distinct calendar months
      const distinctMonths = new Set(
        state.transactions.map(t => `${t.date.getUTCFullYear()}-${t.date.getUTCMonth()}`),
      );
      expect(distinctMonths.size).toBe(12);

      // Second run must be 100% idempotent (0 duplicates)
      const second = await seedDemoForUser(fakePrisma, 'demo@fincheck.dev', now);
      expect(second).toEqual({
        user: 'demo@fincheck.dev',
        emailVerified: false,
        categoriesCreated: 0,
        accountsCreated: 0,
        transactionsCreated: 0,
        budgetsCreated: 0,
      });
      expect(state.accounts).toHaveLength(DEMO_ACCOUNTS.length);
      expect(state.transactions).toHaveLength(expectedTxCount);
      expect(state.budgets).toHaveLength(DEMO_BUDGETS.length);
    });
  });
});
