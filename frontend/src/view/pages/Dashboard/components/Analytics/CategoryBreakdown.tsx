import { CategoryBreakdownItem } from '@/app/entities/Analytics';
import { cn } from '@/app/utils/cn';
import { formatCurrency } from '@/app/utils/formatCurrency';
import { CategoryIcon } from '@/view/components/icons/categories/CategoryIcon';

interface CategoryBreakdownProps {
  items: CategoryBreakdownItem[];
  valuesVisible: boolean;
}

export function CategoryBreakdown({ items, valuesVisible }: CategoryBreakdownProps) {
  return (
    <section
      aria-label='Expense breakdown by category'
      className='bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-2xl p-5 flex flex-col gap-4'
    >
      <div>
        <h2 className='text-base font-bold tracking-[-0.5px] text-gray-900 dark:text-gray-100'>
          Expenses by Category
        </h2>
        <p className='text-xs text-gray-500 dark:text-gray-400'>
          Share of total expenses across the selected period
        </p>
      </div>

      {items.length === 0 ? (
        <p className='text-sm text-gray-500 dark:text-gray-400 py-6 text-center'>
          No expenses recorded in this period yet.
        </p>
      ) : (
        <ul className='flex flex-col gap-3.5'>
          {items.map(item => (
            <li
              key={item.categoryId ?? 'uncategorized'}
              className='flex flex-col gap-1.5'
            >
              <div className='flex items-center justify-between gap-2'>
                <div className='flex items-center gap-2.5 min-w-0'>
                  <CategoryIcon type='outcome' category={item.categoryIcon} />
                  <div className='min-w-0'>
                    <p className='text-sm font-semibold text-gray-900 dark:text-gray-100 truncate'>
                      {item.categoryName}
                    </p>
                    <p className='text-xs text-gray-500 dark:text-gray-400'>
                      {item.transactionCount}{' '}
                      {item.transactionCount === 1 ? 'transaction' : 'transactions'}
                    </p>
                  </div>
                </div>
                <div className='text-right shrink-0'>
                  <p
                    className={cn(
                      'text-sm font-semibold text-gray-900 dark:text-gray-100',
                      !valuesVisible && 'blur-sm select-none',
                    )}
                  >
                    {formatCurrency(item.total)}
                  </p>
                  <p className='text-xs font-medium text-gray-500 dark:text-gray-400'>
                    {item.percentage.toFixed(1)}%
                  </p>
                </div>
              </div>
              <div className='h-2 w-full rounded-full bg-gray-100 dark:bg-gray-800 overflow-hidden'>
                <div
                  className='h-full rounded-full bg-teal-600 dark:bg-teal-400 transition-all'
                  style={{ width: `${Math.min(100, Math.max(2, item.percentage))}%` }}
                />
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
