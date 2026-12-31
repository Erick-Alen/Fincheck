import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/shared/database/prisma.service';
import { calendarFormatter, startOfLocalDay } from 'src/shared/dates/local-calendar';
import { categoryLabel } from '../categories/default-categories';
import type {
  AnalyticsSummaryResponse,
  BudgetAlertStatus,
  BudgetUtilizationItem,
  CategoryBreakdownItem,
  MonthlyCashflowPoint,
} from './analytics.types';
import { AnalyticsSummaryQueryDto } from './dto/analytics-query.dto';

export interface MonthlyCashflowSqlRow {
  year: number;
  month: number; // 1..12 from PostgreSQL EXTRACT(MONTH)
  income: number | string | null;
  outcome: number | string | null;
}

export interface CategoryBreakdownSqlRow {
  category_id: string | null;
  category_name: string | null;
  category_icon: string | null;
  period_total: number | string | null;
  focus_total: number | string | null;
  tx_count: number | bigint | string;
}

const DEFAULT_MONTHS = 12;

export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

export function roundPercent(value: number): number {
  return Math.round(value * 10) / 10;
}

export function computeSavingsRate(income: number, net: number): number {
  if (income <= 0) {
    return 0;
  }
  return roundPercent((net / income) * 100);
}

export function classifyBudgetStatus(utilizationPercent: number): BudgetAlertStatus {
  if (utilizationPercent >= 100) {
    return 'exceeded';
  }
  if (utilizationPercent >= 80) {
    return 'warning';
  }
  return 'ok';
}

function monthLabel(year: number, monthIndex: number): string {
  return `${year}-${String(monthIndex + 1).padStart(2, '0')}`;
}

function resolveLocalYearMonth(now: Date, timeZone: string): { year: number; month: number } {
  const formatted = calendarFormatter(timeZone).format(now); // YYYY-MM-DD
  const [y, m] = formatted.split('-').map(Number);
  return { year: y, month: m - 1 };
}

function localMonthStart(year: number, monthIndex: number, timeZone: string): Date {
  const utcStart = new Date(Date.UTC(year, monthIndex, 1));
  if (timeZone === 'UTC') {
    return utcStart;
  }
  return startOfLocalDay(utcStart.toISOString().slice(0, 10), calendarFormatter(timeZone));
}

export interface ResolvedAnalyticsWindow {
  mode: 'rolling' | 'year';
  months: number;
  year: number | null;
  timeZone: string;
  buckets: Array<{ year: number; month: number }>;
  rangeStart: Date;
  rangeEnd: Date;
  focusYear: number;
  focusMonth: number;
  focusStart: Date;
  focusEnd: Date;
}

export function resolveAnalyticsWindow(
  query: AnalyticsSummaryQueryDto,
  now: Date = new Date(),
): ResolvedAnalyticsWindow {
  const timeZone = query.timeZone?.trim() || 'UTC';
  const current = resolveLocalYearMonth(now, timeZone);

  const mode: 'rolling' | 'year' = query.year !== undefined ? 'year' : 'rolling';
  const months = mode === 'year' ? 12 : (query.months ?? DEFAULT_MONTHS);
  const buckets: Array<{ year: number; month: number }> = [];

  if (mode === 'year' && query.year !== undefined) {
    for (let m = 0; m < 12; m += 1) {
      buckets.push({ year: query.year, month: m });
    }
  } else {
    for (let offset = months - 1; offset >= 0; offset -= 1) {
      const d = new Date(Date.UTC(current.year, current.month - offset, 1));
      buckets.push({ year: d.getUTCFullYear(), month: d.getUTCMonth() });
    }
  }

  const first = buckets[0];
  const last = buckets[buckets.length - 1];
  const rangeStart = localMonthStart(first.year, first.month, timeZone);
  const rangeEnd = localMonthStart(last.year, last.month + 1, timeZone);

  let focusYear: number;
  let focusMonth: number;
  if (query.month !== undefined) {
    if (mode === 'year' && query.year !== undefined) {
      focusYear = query.year;
      focusMonth = query.month;
    } else {
      const matched = [...buckets].reverse().find(b => b.month === query.month);
      focusYear = matched ? matched.year : current.year;
      focusMonth = query.month;
    }
  } else if (mode === 'year' && query.year !== undefined) {
    focusYear = query.year;
    focusMonth = query.year === current.year ? current.month : 11;
  } else {
    focusYear = last.year;
    focusMonth = last.month;
  }

  const focusStart = localMonthStart(focusYear, focusMonth, timeZone);
  const focusEnd = localMonthStart(focusYear, focusMonth + 1, timeZone);

  return {
    mode,
    months,
    year: mode === 'year' ? (query.year ?? null) : null,
    timeZone,
    buckets,
    rangeStart,
    rangeEnd,
    focusYear,
    focusMonth,
    focusStart,
    focusEnd,
  };
}

@Injectable()
export class AnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  async getSummary(
    userId: string,
    query: AnalyticsSummaryQueryDto,
    now: Date = new Date(),
  ): Promise<AnalyticsSummaryResponse> {
    const window = resolveAnalyticsWindow(query, now);

    const [monthlyRows, categoryRows, budgetRows] = await Promise.all([
      this.prisma.$queryRaw<MonthlyCashflowSqlRow[]>(Prisma.sql`
        SELECT
          EXTRACT(YEAR FROM (t.date AT TIME ZONE 'UTC') AT TIME ZONE ${window.timeZone})::int AS year,
          EXTRACT(MONTH FROM (t.date AT TIME ZONE 'UTC') AT TIME ZONE ${window.timeZone})::int AS month,
          COALESCE(SUM(CASE WHEN t.type = 'INCOME' THEN t.value ELSE 0 END), 0)::double precision AS income,
          COALESCE(SUM(CASE WHEN t.type = 'OUTCOME' THEN t.value ELSE 0 END), 0)::double precision AS outcome
        FROM "transactions" t
        WHERE t.user_id = ${userId}::uuid
          AND t.date >= ${window.rangeStart}
          AND t.date < ${window.rangeEnd}
        GROUP BY 1, 2
        ORDER BY 1 ASC, 2 ASC
      `),
      this.prisma.$queryRaw<CategoryBreakdownSqlRow[]>(Prisma.sql`
        SELECT
          t.category_id AS category_id,
          c.name AS category_name,
          c.icon AS category_icon,
          COALESCE(SUM(t.value), 0)::double precision AS period_total,
          COALESCE(
            SUM(t.value) FILTER (WHERE t.date >= ${window.focusStart} AND t.date < ${window.focusEnd}),
            0
          )::double precision AS focus_total,
          COUNT(*)::int AS tx_count
        FROM "transactions" t
        LEFT JOIN "categories" c ON c.id = t.category_id
        WHERE t.user_id = ${userId}::uuid
          AND t.type = 'OUTCOME'
          AND t.date >= ${window.rangeStart}
          AND t.date < ${window.rangeEnd}
        GROUP BY t.category_id, c.name, c.icon
        ORDER BY period_total DESC, c.name ASC NULLS LAST
      `),
      this.prisma.categoryBudget.findMany({
        where: { userId },
        include: {
          category: {
            select: { id: true, name: true, icon: true, type: true },
          },
        },
        orderBy: { category: { name: 'asc' } },
      }),
    ]);

    const monthlyMap = new Map<string, { income: number; outcome: number }>();
    for (const row of monthlyRows) {
      const key = monthLabel(Number(row.year), Number(row.month) - 1);
      monthlyMap.set(key, {
        income: roundMoney(Number(row.income ?? 0)),
        outcome: roundMoney(Number(row.outcome ?? 0)),
      });
    }

    const monthlyCashflow: MonthlyCashflowPoint[] = window.buckets.map(({ year, month }) => {
      const label = monthLabel(year, month);
      const entry = monthlyMap.get(label);
      const income = entry ? entry.income : 0;
      const outcome = entry ? entry.outcome : 0;
      const net = roundMoney(income - outcome);
      return {
        year,
        month,
        label,
        income,
        outcome,
        net,
        savingsRate: computeSavingsRate(income, net),
      };
    });

    const totalIncome = roundMoney(monthlyCashflow.reduce((sum, p) => sum + p.income, 0));
    const totalOutcome = roundMoney(monthlyCashflow.reduce((sum, p) => sum + p.outcome, 0));
    const totalNet = roundMoney(totalIncome - totalOutcome);
    const bucketCount = Math.max(1, monthlyCashflow.length);

    const periodOutcomeTotal = roundMoney(
      categoryRows.reduce((sum, r) => sum + Number(r.period_total ?? 0), 0),
    );
    const focusSpendByCategory = new Map<string, number>();

    const categoryBreakdown: CategoryBreakdownItem[] = categoryRows.map(row => {
      const total = roundMoney(Number(row.period_total ?? 0));
      const focusSpent = roundMoney(Number(row.focus_total ?? 0));
      if (row.category_id) {
        focusSpendByCategory.set(row.category_id, focusSpent);
      }

      const rawName = row.category_name ?? 'Uncategorized';
      const rawIcon = row.category_icon ?? 'other';
      const displayName = row.category_name
        ? categoryLabel({ name: rawName, icon: rawIcon })
        : 'Uncategorized';

      return {
        categoryId: row.category_id,
        categoryName: displayName,
        categoryIcon: rawIcon,
        total,
        percentage: periodOutcomeTotal > 0 ? roundPercent((total / periodOutcomeTotal) * 100) : 0,
        transactionCount: Number(row.tx_count ?? 0),
      };
    });

    const budgets: BudgetUtilizationItem[] = budgetRows
      .map(budget => {
        const monthlyLimit = roundMoney(budget.monthlyLimit);
        const spent = focusSpendByCategory.get(budget.categoryId) ?? 0;
        const remaining = roundMoney(monthlyLimit - spent);
        const utilizationPercent =
          monthlyLimit > 0 ? roundPercent((spent / monthlyLimit) * 100) : 0;
        const status = classifyBudgetStatus(utilizationPercent);
        return {
          id: budget.id,
          categoryId: budget.categoryId,
          categoryName: categoryLabel(budget.category),
          categoryIcon: budget.category.icon,
          monthlyLimit,
          spent,
          remaining,
          utilizationPercent,
          status,
        };
      })
      .sort((a, b) => b.utilizationPercent - a.utilizationPercent || a.categoryName.localeCompare(b.categoryName));

    let warningCount = 0;
    let exceededCount = 0;
    for (const item of budgets) {
      if (item.status === 'exceeded') {
        exceededCount += 1;
      } else if (item.status === 'warning') {
        warningCount += 1;
      }
    }

    return {
      period: {
        mode: window.mode,
        months: window.months,
        year: window.year,
        timeZone: window.timeZone,
        focusYear: window.focusYear,
        focusMonth: window.focusMonth,
        rangeStart: window.rangeStart.toISOString(),
        rangeEnd: window.rangeEnd.toISOString(),
      },
      totals: {
        income: totalIncome,
        outcome: totalOutcome,
        net: totalNet,
        averageMonthlyIncome: roundMoney(totalIncome / bucketCount),
        averageMonthlyOutcome: roundMoney(totalOutcome / bucketCount),
        savingsRate: computeSavingsRate(totalIncome, totalNet),
      },
      monthlyCashflow,
      categoryBreakdown,
      budgets,
      alerts: {
        warningCount,
        exceededCount,
      },
    };
  }
}
