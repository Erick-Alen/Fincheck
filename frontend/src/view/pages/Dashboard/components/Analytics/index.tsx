import { useMemo, useState } from 'react';
import { useAnalyticsSummary } from '@/app/hooks/useAnalytics';
import { useCategories } from '@/app/hooks/useCategories';
import { cn } from '@/app/utils/cn';
import { formatCurrency } from '@/app/utils/formatCurrency';
import { Spinner } from '@/view/components/Spinner';
import { useDashboard } from '../DashboardContext/useDashboardContext';
import { BudgetsSection } from './BudgetsSection';
import { CashflowChart } from './CashflowChart';
import { CategoryBreakdown } from './CategoryBreakdown';

type PeriodSelection =
  | { kind: 'rolling'; months: 6 | 12 }
  | { kind: 'year'; year: number };

export function AnalyticsDashboard() {
  const currentYear = new Date().getFullYear();
  const [period, setPeriod] = useState<PeriodSelection>({ kind: 'rolling', months: 12 });
  const { valuesVisible } = useDashboard();
  const { categories } = useCategories();

  const timeZone = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  }, []);

  const queryParams = useMemo(
    () =>
      period.kind === 'year'
        ? { year: period.year, timeZone }
        : { months: period.months, timeZone },
    [period, timeZone],
  );

  const { data, isPending, isError, refetch } = useAnalyticsSummary(queryParams);

  const expenseCategories = useMemo(
    () => categories.filter(c => c.type === 'OUTCOME'),
    [categories],
  );

  const yearOptions = [currentYear, currentYear - 1, currentYear - 2];

  return (
    <div className='w-full flex flex-col gap-4 pb-10'>
      <div className='flex flex-wrap items-center justify-between gap-3'>
        <div>
          <h1 className='text-lg font-bold tracking-[-0.5px] text-gray-900 dark:text-gray-100'>
            Historical Analytics
          </h1>
          <p className='text-xs text-gray-500 dark:text-gray-400'>
            Track multi-month cashflow, category distribution, and monthly budget limits
          </p>
        </div>

        <div
          role='group'
          aria-label='Analytics period selector'
          className='flex flex-wrap items-center gap-1.5 bg-gray-100 dark:bg-gray-900 p-1 rounded-xl border border-gray-200 dark:border-gray-800'
        >
          <button
            type='button'
            onClick={() => setPeriod({ kind: 'rolling', months: 6 })}
            className={cn(
              'px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors',
              period.kind === 'rolling' && period.months === 6
                ? 'bg-teal-700 text-white'
                : 'text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-800',
            )}
          >
            6M
          </button>
          <button
            type='button'
            onClick={() => setPeriod({ kind: 'rolling', months: 12 })}
            className={cn(
              'px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors',
              period.kind === 'rolling' && period.months === 12
                ? 'bg-teal-700 text-white'
                : 'text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-800',
            )}
          >
            12M
          </button>
          <select
            aria-label='Select calendar year'
            value={period.kind === 'year' ? String(period.year) : ''}
            onChange={e => {
              const val = Number(e.target.value);
              if (Number.isInteger(val) && val >= 2000) {
                setPeriod({ kind: 'year', year: val });
              }
            }}
            className={cn(
              'px-2.5 py-1.5 text-xs font-semibold rounded-lg bg-transparent outline-none cursor-pointer',
              period.kind === 'year'
                ? 'bg-teal-700 text-white'
                : 'text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-800',
            )}
          >
            <option value='' className='text-gray-900 bg-white'>
              By Year
            </option>
            {yearOptions.map(y => (
              <option key={y} value={y} className='text-gray-900 bg-white'>
                {y}
              </option>
            ))}
          </select>
        </div>
      </div>

      {isPending && (
        <div className='py-20 flex items-center justify-center'>
          <Spinner className='w-10 h-10' />
        </div>
      )}

      {isError && !isPending && (
        <div className='rounded-2xl border border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 p-6 text-center flex flex-col items-center gap-3'>
          <p className='text-sm font-medium text-rose-800 dark:text-rose-200'>
            Could not load analytics summary.
          </p>
          <button
            type='button'
            onClick={() => void refetch()}
            className='px-4 py-2 text-xs font-semibold rounded-lg bg-teal-700 text-white hover:bg-teal-800'
          >
            Try again
          </button>
        </div>
      )}

      {data && !isPending && (
        <>
          <div className='grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3'>
            <div className='bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-2xl p-4'>
              <span className='text-xs font-medium text-gray-500 dark:text-gray-400'>
                Total Income
              </span>
              <p
                className={cn(
                  'mt-1 text-xl font-bold text-teal-700 dark:text-teal-400',
                  !valuesVisible && 'blur-sm select-none',
                )}
              >
                {formatCurrency(data.totals.income)}
              </p>
              <span className='text-[11px] text-gray-500 dark:text-gray-400'>
                Avg{' '}
                <span className={cn(!valuesVisible && 'blur-sm select-none')}>
                  {formatCurrency(data.totals.averageMonthlyIncome)}
                </span>
                /mo
              </span>
            </div>

            <div className='bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-2xl p-4'>
              <span className='text-xs font-medium text-gray-500 dark:text-gray-400'>
                Total Expenses
              </span>
              <p
                className={cn(
                  'mt-1 text-xl font-bold text-rose-600 dark:text-rose-400',
                  !valuesVisible && 'blur-sm select-none',
                )}
              >
                {formatCurrency(data.totals.outcome)}
              </p>
              <span className='text-[11px] text-gray-500 dark:text-gray-400'>
                Avg{' '}
                <span className={cn(!valuesVisible && 'blur-sm select-none')}>
                  {formatCurrency(data.totals.averageMonthlyOutcome)}
                </span>
                /mo
              </span>
            </div>

            <div className='bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-2xl p-4'>
              <span className='text-xs font-medium text-gray-500 dark:text-gray-400'>
                Net Cashflow
              </span>
              <p
                className={cn(
                  'mt-1 text-xl font-bold',
                  data.totals.net >= 0
                    ? 'text-indigo-700 dark:text-indigo-400'
                    : 'text-rose-600 dark:text-rose-400',
                  !valuesVisible && 'blur-sm select-none',
                )}
              >
                {formatCurrency(data.totals.net)}
              </p>
              <span className='text-[11px] text-gray-500 dark:text-gray-400'>
                {data.period.mode === 'year'
                  ? `Calendar year ${data.period.year}`
                  : `Last ${data.period.months} months`}
              </span>
            </div>

            <div className='bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-2xl p-4'>
              <span className='text-xs font-medium text-gray-500 dark:text-gray-400'>
                Savings Rate
              </span>
              <p className='mt-1 text-xl font-bold text-gray-900 dark:text-gray-100'>
                {data.totals.savingsRate.toFixed(1)}%
              </p>
              <span className='text-[11px] text-gray-500 dark:text-gray-400'>
                {data.alerts.exceededCount > 0
                  ? `${data.alerts.exceededCount} budget alert(s)`
                  : data.alerts.warningCount > 0
                    ? `${data.alerts.warningCount} near limit`
                    : 'All budgets on track'}
              </span>
            </div>
          </div>

          <CashflowChart data={data.monthlyCashflow} valuesVisible={valuesVisible} />

          <div className='grid grid-cols-1 lg:grid-cols-2 gap-4'>
            <CategoryBreakdown items={data.categoryBreakdown} valuesVisible={valuesVisible} />
            <BudgetsSection
              budgets={data.budgets}
              alerts={data.alerts}
              expenseCategories={expenseCategories}
              focusMonth={data.period.focusMonth}
              focusYear={data.period.focusYear}
              valuesVisible={valuesVisible}
            />
          </div>
        </>
      )}
    </div>
  );
}
