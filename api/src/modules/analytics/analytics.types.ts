export type BudgetAlertStatus = 'ok' | 'warning' | 'exceeded';

export interface MonthlyCashflowPoint {
  year: number;
  month: number; // 0-indexed (0 = Jan .. 11 = Dec)
  label: string; // e.g. "2026-01"
  income: number;
  outcome: number;
  net: number;
  savingsRate: number;
}

export interface CategoryBreakdownItem {
  categoryId: string | null;
  categoryName: string;
  categoryIcon: string;
  total: number;
  percentage: number;
  transactionCount: number;
}

export interface BudgetUtilizationItem {
  id: string;
  categoryId: string;
  categoryName: string;
  categoryIcon: string;
  monthlyLimit: number;
  spent: number;
  remaining: number;
  utilizationPercent: number;
  status: BudgetAlertStatus;
}

export interface AnalyticsPeriodMetadata {
  mode: 'rolling' | 'year';
  months: number;
  year: number | null;
  timeZone: string;
  focusYear: number;
  focusMonth: number; // 0-indexed
  rangeStart: string;
  rangeEnd: string;
}

export interface AnalyticsTotals {
  income: number;
  outcome: number;
  net: number;
  averageMonthlyIncome: number;
  averageMonthlyOutcome: number;
  savingsRate: number;
}

export interface AnalyticsAlertsSummary {
  warningCount: number;
  exceededCount: number;
}

export interface AnalyticsSummaryResponse {
  period: AnalyticsPeriodMetadata;
  totals: AnalyticsTotals;
  monthlyCashflow: MonthlyCashflowPoint[];
  categoryBreakdown: CategoryBreakdownItem[];
  budgets: BudgetUtilizationItem[];
  alerts: AnalyticsAlertsSummary;
}

export interface CategoryBudgetItem {
  id: string;
  categoryId: string;
  monthlyLimit: number;
  category: {
    id: string;
    name: string;
    icon: string;
    type: 'INCOME' | 'OUTCOME';
  };
}
