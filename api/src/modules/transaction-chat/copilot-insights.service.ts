import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { AnalyticsService, roundPercent } from '../analytics/analytics.service';
import type { BudgetAlertStatus } from '../analytics/analytics.types';

export interface BudgetInsightCard {
  kind: 'budget';
  month: string;
  timeZone: string;
  categoryId: string;
  categoryName: string;
  spent: number;
  monthlyLimit: number;
  utilizationPercent: number;
  status: Extract<BudgetAlertStatus, 'warning' | 'exceeded'>;
}

export interface SpikeInsightCard {
  kind: 'spike';
  month: string;
  previousMonth: string;
  timeZone: string;
  currentOutcome: number;
  previousOutcome: number;
  increasePercent: number;
}

export interface UnbudgetedInsightCard {
  kind: 'unbudgeted';
  month: string;
  timeZone: string;
  categoryId: string | null;
  categoryName: string;
  total: number;
}

export type CopilotInsightCard =
  | BudgetInsightCard
  | SpikeInsightCard
  | UnbudgetedInsightCard;

export interface CopilotInsightsResponse {
  items: CopilotInsightCard[];
}

function compareUuidAsc(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

@Injectable()
export class CopilotInsightsService {
  constructor(private readonly analytics: AnalyticsService) {}

  async getInsights(
    userId: string,
    timeZone: string,
    now: Date = new Date(),
  ): Promise<CopilotInsightsResponse> {
    try {
      const [twoMonth, oneMonth] = await Promise.all([
        this.analytics.getSummary(userId, { months: 2, timeZone }, now),
        this.analytics.getSummary(userId, { months: 1, timeZone }, now),
      ]);

      const cards: CopilotInsightCard[] = [];
      const previousBucket = twoMonth.monthlyCashflow[0];
      const focusBucket = twoMonth.monthlyCashflow[twoMonth.monthlyCashflow.length - 1];
      const focusMonth = focusBucket?.label ?? oneMonth.monthlyCashflow[0]?.label;

      if (!focusMonth) {
        return { items: [] };
      }

      // 1. Top budget card (warning >= 80% or exceeded >= 100%), highest utilization then category UUID asc.
      const flaggedBudgets = twoMonth.budgets
        .filter(
          (item): item is typeof item & { status: 'warning' | 'exceeded' } =>
            item.status === 'warning' || item.status === 'exceeded',
        )
        .sort(
          (a, b) =>
            b.utilizationPercent - a.utilizationPercent ||
            compareUuidAsc(a.categoryId, b.categoryId),
        );

      if (flaggedBudgets.length > 0) {
        const top = flaggedBudgets[0];
        cards.push({
          kind: 'budget',
          month: focusMonth,
          timeZone,
          categoryId: top.categoryId,
          categoryName: top.categoryName,
          spent: top.spent,
          monthlyLimit: top.monthlyLimit,
          utilizationPercent: top.utilizationPercent,
          status: top.status,
        });
      }

      // 2. Month-over-month spending spike (>= 1.20x previous outcome using exact integer cents).
      if (previousBucket && focusBucket) {
        const prevCents = Math.round(previousBucket.outcome * 100);
        const currCents = Math.round(focusBucket.outcome * 100);
        if (prevCents > 0 && currCents * 100 >= prevCents * 120) {
          const increasePercent = roundPercent(((currCents - prevCents) / prevCents) * 100);
          cards.push({
            kind: 'spike',
            month: focusBucket.label,
            previousMonth: previousBucket.label,
            timeZone,
            currentOutcome: focusBucket.outcome,
            previousOutcome: previousBucket.outcome,
            increasePercent,
          });
        }
      }

      // 3. Top focus-month category spend (from months: 1 summary).
      // Emit only if the winner has no CategoryBudget or is Uncategorized (null categoryId).
      const budgetedCategoryIds = new Set(twoMonth.budgets.map(b => b.categoryId));
      const positiveFocusCategories = oneMonth.categoryBreakdown
        .filter(item => item.total > 0)
        .sort((a, b) => b.total - a.total || compareUuidAsc(a.categoryId, b.categoryId));

      if (positiveFocusCategories.length > 0) {
        const winner = positiveFocusCategories[0];
        if (winner.categoryId === null || !budgetedCategoryIds.has(winner.categoryId)) {
          cards.push({
            kind: 'unbudgeted',
            month: focusMonth,
            timeZone,
            categoryId: winner.categoryId,
            categoryName: winner.categoryName,
            total: winner.total,
          });
        }
      }

      return { items: cards };
    } catch {
      throw new ServiceUnavailableException('Proactive insights are temporarily unavailable.');
    }
  }
}
