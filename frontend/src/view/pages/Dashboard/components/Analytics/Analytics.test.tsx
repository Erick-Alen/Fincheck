import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError } from 'axios';
import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AnalyticsSummary } from '@/app/entities/Analytics';
import { httpClient } from '@/app/services/httpClient';
import { DashboardProvider } from '../DashboardContext';
import { AnalyticsDashboard } from './index';

function reply(config: InternalAxiosRequestConfig, data: unknown, status = 200): AxiosResponse {
  const response = { status, data, config, statusText: String(status), headers: {} };
  if (status >= 400) {
    throw new AxiosError(`HTTP ${status}`, 'ERR_BAD_RESPONSE', config, undefined, response);
  }
  return response;
}

const sampleCategories = [
  { id: 'cat-food', name: 'Food', icon: 'food', type: 'OUTCOME' },
  { id: 'cat-groceries', name: 'Groceries', icon: 'grocery', type: 'OUTCOME' },
  { id: 'cat-home', name: 'Home', icon: 'home', type: 'OUTCOME' },
  { id: 'cat-transport', name: 'Transport', icon: 'transport', type: 'OUTCOME' },
  { id: 'cat-salary', name: 'Salary', icon: 'salary', type: 'INCOME' },
];

function makeSummary(months = 12, year: number | null = null): AnalyticsSummary {
  const monthlyCashflow = Array.from({ length: months }, (_, idx) => ({
    year: year ?? 2026,
    month: idx % 12,
    label: `${year ?? 2026}-${String((idx % 12) + 1).padStart(2, '0')}`,
    income: 8000,
    outcome: 4500,
    net: 3500,
    savingsRate: 43.8,
  }));

  return {
    period: {
      mode: year ? 'year' : 'rolling',
      months,
      year,
      timeZone: 'UTC',
      focusYear: year ?? 2026,
      focusMonth: 11,
      rangeStart: '2026-01-01T00:00:00.000Z',
      rangeEnd: '2027-01-01T00:00:00.000Z',
    },
    totals: {
      income: 8000 * months,
      outcome: 4500 * months,
      net: 3500 * months,
      averageMonthlyIncome: 8000,
      averageMonthlyOutcome: 4500,
      savingsRate: 43.8,
    },
    monthlyCashflow,
    categoryBreakdown: [
      {
        categoryId: 'cat-home',
        categoryName: 'Home',
        categoryIcon: 'home',
        total: 24000,
        percentage: 55.6,
        transactionCount: 12,
      },
      {
        categoryId: 'cat-food',
        categoryName: 'Food',
        categoryIcon: 'food',
        total: 7200,
        percentage: 16.7,
        transactionCount: 24,
      },
    ],
    budgets: [
      {
        id: 'bud-food',
        categoryId: 'cat-food',
        categoryName: 'Food',
        categoryIcon: 'food',
        monthlyLimit: 500,
        spent: 620,
        remaining: -120,
        utilizationPercent: 124,
        status: 'exceeded',
      },
      {
        id: 'bud-groceries',
        categoryId: 'cat-groceries',
        categoryName: 'Groceries',
        categoryIcon: 'grocery',
        monthlyLimit: 1000,
        spent: 880,
        remaining: 120,
        utilizationPercent: 88,
        status: 'warning',
      },
      {
        id: 'bud-home',
        categoryId: 'cat-home',
        categoryName: 'Home',
        categoryIcon: 'home',
        monthlyLimit: 2600,
        spent: 2100,
        remaining: 500,
        utilizationPercent: 80.8,
        status: 'ok',
      },
    ],
    alerts: {
      warningCount: 1,
      exceededCount: 1,
    },
  };
}

let originalAdapter: typeof httpClient.defaults.adapter;

afterEach(() => {
  cleanup();
  if (originalAdapter !== undefined) {
    httpClient.defaults.adapter = originalAdapter;
  }
  localStorage.clear();
});

function renderAnalytics(adapterImpl: AxiosAdapter) {
  originalAdapter = httpClient.defaults.adapter;
  httpClient.defaults.adapter = adapterImpl;
  localStorage.setItem('fincheck:valuesVisible', 'true');

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <DashboardProvider>
        <AnalyticsDashboard />
      </DashboardProvider>
    </QueryClientProvider>,
  );
}

describe('AnalyticsDashboard', () => {
  it('renders KPI cards, 12-month cashflow chart, category breakdown, and budget alert banner', async () => {
    const adapter = vi.fn<AxiosAdapter>(async config => {
      if (config.url === '/analytics/summary') {
        return reply(config, makeSummary(12, null));
      }
      if (config.url === '/categories') {
        return reply(config, sampleCategories);
      }
      return reply(config, {}, 404);
    });

    renderAnalytics(adapter);

    expect(await screen.findByText('Historical Analytics')).toBeInTheDocument();
    expect(await screen.findByText('Income vs Expenses & Net Cashflow')).toBeInTheDocument();
    expect(screen.getAllByText('43.8%').length).toBeGreaterThanOrEqual(1);

    // Overspend alert banner
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('1 budget exceeded');
    expect(alert).toHaveTextContent('1 budget near limit');

    // Budget status badges
    const foodRow = screen.getByTestId('budget-row-cat-food');
    expect(within(foodRow).getByText(/Exceeded \(124%\)/)).toBeInTheDocument();

    const groceriesRow = screen.getByTestId('budget-row-cat-groceries');
    expect(within(groceriesRow).getByText(/Near limit \(88%\)/)).toBeInTheDocument();
  });

  it('switches between 6M, 12M, and calendar year periods and supports inline budget create/edit/delete', async () => {
    const user = userEvent.setup();
    const summaryCalls: Array<Record<string, unknown>> = [];
    const putCalls: Array<{ url?: string; body: unknown }> = [];
    const deleteCalls: string[] = [];

    const adapter = vi.fn<AxiosAdapter>(async config => {
      if (config.url === '/analytics/summary') {
        summaryCalls.push((config.params ?? {}) as Record<string, unknown>);
        const year = config.params?.year ? Number(config.params.year) : null;
        const months = config.params?.months ? Number(config.params.months) : 12;
        return reply(config, makeSummary(months, year));
      }
      if (config.url === '/categories') {
        return reply(config, sampleCategories);
      }
      if (config.url?.startsWith('/budgets/') && config.method === 'put') {
        putCalls.push({ url: config.url, body: JSON.parse(String(config.data)) });
        return reply(config, {
          id: 'bud-new',
          categoryId: config.url.replace('/budgets/', ''),
          monthlyLimit: JSON.parse(String(config.data)).monthlyLimit,
          category: sampleCategories[3],
        });
      }
      if (config.url?.startsWith('/budgets/') && config.method === 'delete') {
        deleteCalls.push(config.url);
        return reply(config, null, 204);
      }
      return reply(config, {}, 404);
    });

    renderAnalytics(adapter);
    await screen.findByText('Income vs Expenses & Net Cashflow');

    // Switch to 6M
    await user.click(screen.getByRole('button', { name: '6M' }));
    await waitFor(() => {
      expect(summaryCalls.some(p => p.months === 6)).toBe(true);
    });

    // Switch to a calendar year
    const currentYear = new Date().getFullYear();
    await user.selectOptions(screen.getByLabelText('Select calendar year'), String(currentYear - 1));
    await waitFor(() => {
      expect(summaryCalls.some(p => p.year === currentYear - 1)).toBe(true);
    });

    // Inline edit existing budget (Food)
    const foodRow = screen.getByTestId('budget-row-cat-food');
    await user.click(within(foodRow).getByRole('button', { name: 'Edit' }));
    const editInput = within(foodRow).getByLabelText('Monthly limit for Food');
    await user.clear(editInput);
    await user.type(editInput, '750');
    await user.click(within(foodRow).getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(putCalls).toContainEqual({
        url: '/budgets/cat-food',
        body: { monthlyLimit: 750 },
      });
    });

    // Create budget for unbudgeted expense category (Transport)
    await user.type(screen.getByLabelText('Monthly limit (R$)'), '420');
    await user.click(screen.getByRole('button', { name: 'Set budget' }));

    await waitFor(() => {
      expect(putCalls).toContainEqual({
        url: '/budgets/cat-transport',
        body: { monthlyLimit: 420 },
      });
    });

    // Delete budget (Groceries)
    const groceriesRow = screen.getByTestId('budget-row-cat-groceries');
    await user.click(within(groceriesRow).getByRole('button', { name: 'Remove' }));

    await waitFor(() => {
      expect(deleteCalls).toContain('/budgets/cat-groceries');
    });
  });
});
