import { FormEvent, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { MONTHS } from '@/app/config/constants';
import { BudgetUtilizationItem } from '@/app/entities/Analytics';
import { Category } from '@/app/entities/Category';
import { useDeleteBudget, useUpsertBudget } from '@/app/hooks/useAnalytics';
import { cn } from '@/app/utils/cn';
import { formatCurrency } from '@/app/utils/formatCurrency';
import { CategoryIcon } from '@/view/components/icons/categories/CategoryIcon';

interface BudgetsSectionProps {
  budgets: BudgetUtilizationItem[];
  alerts: { warningCount: number; exceededCount: number };
  expenseCategories: Category[];
  focusMonth: number;
  focusYear: number;
  valuesVisible: boolean;
}

const STATUS_META: Record<
  BudgetUtilizationItem['status'],
  { label: string; badgeClass: string; barClass: string }
> = {
  ok: {
    label: 'On track',
    badgeClass: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
    barClass: 'bg-emerald-500 dark:bg-emerald-400',
  },
  warning: {
    label: 'Near limit',
    badgeClass: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
    barClass: 'bg-amber-500 dark:bg-amber-400',
  },
  exceeded: {
    label: 'Exceeded',
    badgeClass: 'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300',
    barClass: 'bg-rose-600 dark:bg-rose-400',
  },
};

export function BudgetsSection({
  budgets,
  alerts,
  expenseCategories,
  focusMonth,
  focusYear,
  valuesVisible,
}: BudgetsSectionProps) {
  const { mutateAsync: upsertBudget, isPending: isSaving } = useUpsertBudget();
  const { mutateAsync: deleteBudget, isPending: isDeleting } = useDeleteBudget();

  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('');
  const [limitInput, setLimitInput] = useState<string>('');
  const [editingCategoryId, setEditingCategoryId] = useState<string | null>(null);
  const [editingLimit, setEditingLimit] = useState<string>('');

  const availableCategories = useMemo(() => {
    const budgeted = new Set(budgets.map(b => b.categoryId));
    return expenseCategories.filter(cat => !budgeted.has(cat.id));
  }, [budgets, expenseCategories]);

  async function handleCreateBudget(event: FormEvent) {
    event.preventDefault();
    const categoryId = selectedCategoryId || availableCategories[0]?.id;
    const parsedLimit = Number(limitInput.replace(',', '.'));
    if (!categoryId || !Number.isFinite(parsedLimit) || parsedLimit <= 0) {
      toast.error('Select a category and enter a positive monthly limit.');
      return;
    }

    try {
      await upsertBudget({ categoryId, monthlyLimit: parsedLimit });
      toast.success('Budget saved.');
      setSelectedCategoryId('');
      setLimitInput('');
    } catch {
      toast.error('Could not save budget.');
    }
  }

  async function handleSaveInlineEdit(categoryId: string) {
    const parsedLimit = Number(editingLimit.replace(',', '.'));
    if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
      toast.error('Enter a positive monthly limit.');
      return;
    }

    try {
      await upsertBudget({ categoryId, monthlyLimit: parsedLimit });
      toast.success('Budget updated.');
      setEditingCategoryId(null);
      setEditingLimit('');
    } catch {
      toast.error('Could not update budget.');
    }
  }

  async function handleDelete(categoryId: string) {
    try {
      await deleteBudget(categoryId);
      toast.success('Budget removed.');
    } catch {
      toast.error('Could not remove budget.');
    }
  }

  return (
    <section
      aria-label='Category budgets and alerts'
      className='bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-2xl p-5 flex flex-col gap-4'
    >
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <div>
          <h2 className='text-base font-bold tracking-[-0.5px] text-gray-900 dark:text-gray-100'>
            Monthly Category Budgets
          </h2>
          <p className='text-xs text-gray-500 dark:text-gray-400'>
            Utilization for {MONTHS[focusMonth]} {focusYear} (warning at 80%, alert at 100%)
          </p>
        </div>
      </div>

      {(alerts.exceededCount > 0 || alerts.warningCount > 0) && (
        <div
          role='alert'
          className={cn(
            'rounded-xl px-3.5 py-2.5 text-xs font-medium border flex flex-wrap items-center gap-2',
            alerts.exceededCount > 0
              ? 'bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-950/60 dark:text-rose-200 dark:border-rose-900'
              : 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-900',
          )}
        >
          {alerts.exceededCount > 0 && (
            <span>
              {alerts.exceededCount}{' '}
              {alerts.exceededCount === 1 ? 'budget exceeded' : 'budgets exceeded'} (≥ 100%)
            </span>
          )}
          {alerts.exceededCount > 0 && alerts.warningCount > 0 && <span>•</span>}
          {alerts.warningCount > 0 && (
            <span>
              {alerts.warningCount}{' '}
              {alerts.warningCount === 1 ? 'budget near limit' : 'budgets near limit'} (≥ 80%)
            </span>
          )}
        </div>
      )}

      {budgets.length === 0 ? (
        <p className='text-sm text-gray-500 dark:text-gray-400 py-4 text-center'>
          No category budgets configured yet. Add a monthly limit below to track overspending.
        </p>
      ) : (
        <ul className='flex flex-col gap-3.5'>
          {budgets.map(budget => {
            const meta = STATUS_META[budget.status];
            const isEditing = editingCategoryId === budget.categoryId;

            return (
              <li
                key={budget.id}
                data-testid={`budget-row-${budget.categoryId}`}
                className='p-3 rounded-xl bg-gray-50 dark:bg-gray-800/60 border border-gray-200/70 dark:border-gray-700/60 flex flex-col gap-2'
              >
                <div className='flex items-center justify-between gap-2'>
                  <div className='flex items-center gap-2.5 min-w-0'>
                    <CategoryIcon type='outcome' category={budget.categoryIcon} />
                    <div className='min-w-0'>
                      <div className='flex items-center gap-2 flex-wrap'>
                        <span className='text-sm font-semibold text-gray-900 dark:text-gray-100 truncate'>
                          {budget.categoryName}
                        </span>
                        <span
                          className={cn(
                            'text-[11px] font-semibold px-2 py-0.5 rounded-full',
                            meta.badgeClass,
                          )}
                        >
                          {meta.label} ({budget.utilizationPercent.toFixed(0)}%)
                        </span>
                      </div>
                      <p className='text-xs text-gray-500 dark:text-gray-400'>
                        <span className={cn(!valuesVisible && 'blur-sm select-none')}>
                          {formatCurrency(budget.spent)}
                        </span>{' '}
                        of{' '}
                        <span className={cn(!valuesVisible && 'blur-sm select-none')}>
                          {formatCurrency(budget.monthlyLimit)}
                        </span>
                        {budget.remaining < 0 ? (
                          <span className='text-rose-600 dark:text-rose-400 font-medium'>
                            {' '}
                            (over by{' '}
                            <span className={cn(!valuesVisible && 'blur-sm select-none')}>
                              {formatCurrency(Math.abs(budget.remaining))}
                            </span>
                            )
                          </span>
                        ) : (
                          <span>
                            {' '}
                            (
                            <span className={cn(!valuesVisible && 'blur-sm select-none')}>
                              {formatCurrency(budget.remaining)}
                            </span>{' '}
                            left)
                          </span>
                        )}
                      </p>
                    </div>
                  </div>

                  <div className='flex items-center gap-1.5 shrink-0'>
                    {!isEditing && (
                      <>
                        <button
                          type='button'
                          onClick={() => {
                            setEditingCategoryId(budget.categoryId);
                            setEditingLimit(String(budget.monthlyLimit));
                          }}
                          className='text-xs font-medium px-2 py-1 rounded-lg text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors'
                        >
                          Edit
                        </button>
                        <button
                          type='button'
                          disabled={isDeleting}
                          onClick={() => void handleDelete(budget.categoryId)}
                          className='text-xs font-medium px-2 py-1 rounded-lg text-rose-600 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-950 transition-colors disabled:opacity-50'
                        >
                          Remove
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <div className='h-2 w-full rounded-full bg-gray-200 dark:bg-gray-700 overflow-hidden'>
                  <div
                    className={cn('h-full rounded-full transition-all', meta.barClass)}
                    style={{ width: `${Math.min(100, Math.max(2, budget.utilizationPercent))}%` }}
                  />
                </div>

                {isEditing && (
                  <div className='flex items-center gap-2 pt-1'>
                    <input
                      type='number'
                      step='0.01'
                      min='0.01'
                      aria-label={`Monthly limit for ${budget.categoryName}`}
                      value={editingLimit}
                      onChange={e => setEditingLimit(e.target.value)}
                      className='w-32 px-2.5 py-1 text-xs rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-gray-900 dark:text-gray-100'
                    />
                    <button
                      type='button'
                      disabled={isSaving}
                      onClick={() => void handleSaveInlineEdit(budget.categoryId)}
                      className='text-xs font-semibold px-3 py-1 rounded-lg bg-teal-700 hover:bg-teal-800 text-white disabled:opacity-50'
                    >
                      Save
                    </button>
                    <button
                      type='button'
                      onClick={() => {
                        setEditingCategoryId(null);
                        setEditingLimit('');
                      }}
                      className='text-xs font-medium px-2.5 py-1 rounded-lg text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700'
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {availableCategories.length > 0 && (
        <form
          onSubmit={handleCreateBudget}
          aria-label='Add category budget'
          className='pt-3 border-t border-gray-200 dark:border-gray-800 flex flex-wrap items-end gap-2'
        >
          <div className='flex-1 min-w-[140px] flex flex-col gap-1'>
            <label
              htmlFor='budget-category-select'
              className='text-xs font-medium text-gray-600 dark:text-gray-300'
            >
              Expense category
            </label>
            <select
              id='budget-category-select'
              value={selectedCategoryId || availableCategories[0]?.id || ''}
              onChange={e => setSelectedCategoryId(e.target.value)}
              className='h-9 px-2.5 text-xs rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100'
            >
              {availableCategories.map(cat => (
                <option key={cat.id} value={cat.id}>
                  {cat.name}
                </option>
              ))}
            </select>
          </div>

          <div className='w-36 flex flex-col gap-1'>
            <label
              htmlFor='budget-limit-input'
              className='text-xs font-medium text-gray-600 dark:text-gray-300'
            >
              Monthly limit (R$)
            </label>
            <input
              id='budget-limit-input'
              type='number'
              step='0.01'
              min='0.01'
              placeholder='e.g. 800'
              value={limitInput}
              onChange={e => setLimitInput(e.target.value)}
              className='h-9 px-2.5 text-xs rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100'
            />
          </div>

          <button
            type='submit'
            disabled={isSaving}
            className='h-9 px-4 text-xs font-semibold rounded-lg bg-teal-700 hover:bg-teal-800 text-white transition-colors disabled:opacity-50'
          >
            Set budget
          </button>
        </form>
      )}
    </section>
  );
}
