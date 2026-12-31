export type BudgetAlertStatus = 'ok' | 'warning' | 'exceeded';

export interface MonthlyCashflowPoint {
  year: number;
  month: number;
  label: string;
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

export interface AnalyticsSummary {
  period: {
    mode: 'rolling' | 'year';
    months: number;
    year: number | null;
    timeZone: string;
    focusYear: number;
    focusMonth: number;
    rangeStart: string;
    rangeEnd: string;
  };
  totals: {
    income: number;
    outcome: number;
    net: number;
    averageMonthlyIncome: number;
    averageMonthlyOutcome: number;
    savingsRate: number;
  };
  monthlyCashflow: MonthlyCashflowPoint[];
  categoryBreakdown: CategoryBreakdownItem[];
  budgets: BudgetUtilizationItem[];
  alerts: {
    warningCount: number;
    exceededCount: number;
  };
}

export interface CategoryBudget {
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
