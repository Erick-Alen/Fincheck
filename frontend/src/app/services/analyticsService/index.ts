import { AnalyticsSummary, CategoryBudget } from '@/app/entities/Analytics';
import { httpClient } from '../httpClient';

export interface AnalyticsSummaryParams {
  months?: number;
  year?: number;
  month?: number;
  timeZone?: string;
}

async function getSummary(params: AnalyticsSummaryParams): Promise<AnalyticsSummary> {
  const { data } = await httpClient.get<AnalyticsSummary>('/analytics/summary', {
    params,
  });
  return data;
}

async function listBudgets(): Promise<CategoryBudget[]> {
  const { data } = await httpClient.get<CategoryBudget[]>('/budgets');
  return data;
}

async function upsertBudget(categoryId: string, monthlyLimit: number): Promise<CategoryBudget> {
  const { data } = await httpClient.put<CategoryBudget>(`/budgets/${categoryId}`, {
    monthlyLimit,
  });
  return data;
}

async function deleteBudget(categoryId: string): Promise<void> {
  await httpClient.delete(`/budgets/${categoryId}`);
}

export const analyticsService = {
  getSummary,
  listBudgets,
  upsertBudget,
  deleteBudget,
};
