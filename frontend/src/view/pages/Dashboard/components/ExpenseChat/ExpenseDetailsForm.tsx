import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useBankAccounts } from '@/app/hooks/useBankAccounts';
import { useCategories } from '@/app/hooks/useCategories';
import type { ExpenseDraft, ExpenseProposal } from '@/app/services/expenseChatService';
import { Button } from '@/view/components/Button';

type ExpenseDetailsFormProps = {
  preview: Extract<ExpenseProposal, { action: 'CREATE_EXPENSE' }>['preview'];
  pending: boolean;
  onReview: (draft: ExpenseDraft) => void;
  onCancel: () => void;
};

const fieldClass = 'w-full rounded-xl border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 focus:border-teal-700 dark:focus:border-teal-500 focus:outline-none';

export function ExpenseDetailsForm({ preview, pending, onReview, onCancel }: ExpenseDetailsFormProps) {
  const { accounts } = useBankAccounts();
  const { categories } = useCategories();
  const expenseCategories = categories.filter(category => category.type === 'OUTCOME');
  const description = useRef<HTMLInputElement>(null);
  const [bankAccountId, setBankAccountId] = useState(preview.bankAccountId);
  const [categoryId, setCategoryId] = useState(preview.categoryId);
  const [validationError, setValidationError] = useState('');

  useEffect(() => {
    description.current?.focus();
  }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = String(data.get('name')).trim();
    const amount = String(data.get('amount')).trim();
    const amountCents = Math.round(Number(amount.replace(',', '.')) * 100);
    if (!name) {
      setValidationError('Enter a description.');
      description.current?.focus();
      return;
    }
    if (!/^\d+(?:[.,]\d{1,2})?$/.test(amount) || amountCents < 1 || amountCents > 2_147_483_647) {
      setValidationError('Enter an amount between R$ 0,01 and R$ 21.474.836,47 with up to two decimal places.');
      return;
    }
    setValidationError('');
    onReview({
      name,
      amountCents,
      dateText: String(data.get('date')),
      bankAccountId,
      categoryId,
    });
  }

  return (
    <form onSubmit={submit} className='flex min-h-0 flex-col gap-4'>
      <div className='min-h-0 space-y-3 overflow-y-auto p-1'>
        <h3 className='text-base font-semibold text-gray-900 dark:text-gray-100'>Edit expense details</h3>
        <fieldset disabled={pending} className='grid gap-3 text-sm font-medium text-gray-800 dark:text-gray-200 sm:grid-cols-2'>
          <label className='grid gap-1 sm:col-span-2'>
            Description
            <input ref={description} name='name' defaultValue={preview.name} required maxLength={120} className={fieldClass} />
          </label>
          <label className='grid gap-1'>
            Amount (BRL)
            <input name='amount' inputMode='decimal' defaultValue={(preview.amountCents / 100).toFixed(2).replace('.', ',')}
              required maxLength={20} className={fieldClass} />
          </label>
          <label className='grid gap-1'>
            Date
            <input name='date' type='date' defaultValue={preview.date} required className={fieldClass} />
          </label>
          <label className='grid gap-1'>
            Account
            <select value={bankAccountId} onChange={event => setBankAccountId(event.target.value)} required className={fieldClass}>
              {accounts.map(account => <option key={account.id} value={account.id}>{account.name}</option>)}
              {!accounts.some(account => account.id === preview.bankAccountId) && (
                <option value={preview.bankAccountId}>{preview.account}</option>
              )}
            </select>
          </label>
          <label className='grid gap-1'>
            Category
            <select value={categoryId} onChange={event => setCategoryId(event.target.value)} required className={fieldClass}>
              {expenseCategories.map(category => <option key={category.id} value={category.id}>{category.name}</option>)}
              {!expenseCategories.some(category => category.id === preview.categoryId) && (
                <option value={preview.categoryId}>{preview.category}</option>
              )}
            </select>
          </label>
        </fieldset>
        {validationError && <p role='alert' className='text-sm text-red-700 dark:text-red-400'>{validationError}</p>}
      </div>
      <div className='flex flex-wrap justify-end gap-2'>
        <Button type='button' variant='ghost' disabled={pending} onClick={onCancel}>Back to preview</Button>
        <Button type='submit' aria-label='Review changes' isPending={pending}>Review changes</Button>
      </div>
    </form>
  );
}
