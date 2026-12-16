import type { BankAccount } from '@/app/entities/BankAccount';
import { Input } from '@/view/components/Input';
import { Select } from '@/view/components/Select';
import { ColorsDropdownInput } from '@/view/components/ColorsDropdownInput';
import { Button } from '@/view/components/Button';
import { Controller } from 'react-hook-form';
import { InputCurrency } from '@/view/components/InputCurrency';
import { useNewAccountModalController } from './useNewAccountModalController';

type NewAccountFormProps = {
  onCreated: (account: Pick<BankAccount, 'id' | 'name'>) => void;
  onCancel?: () => void;
};

export function NewAccountForm({ onCreated, onCancel }: NewAccountFormProps) {
  const { register, control, errors, onSubmit, isPending } = useNewAccountModalController({
    onCreated,
    defaults: onCancel ? { initialBalance: '0', type: 'CHECKING', color: '#12B886' } : { type: 'INVESTMENT', color: '' },
  });
  return (
    <form onSubmit={onSubmit} className='space-y-4'>
      <div className='flex flex-col gap-2'>
        <span className='text-gray-600 dark:text-gray-400 tracking-[0.5px] text-xs'>Balance</span>
        <div className='flex items-center gap-2'>
          <span className='text-gray-600 dark:text-gray-400 tracking-[0.5px] text-lg'>R$</span>
          <Controller
            render={({ field: { onChange, value } }) => (
              <InputCurrency
                ariaLabel='Starting balance'
                error={errors.initialBalance?.message}
                onChange={onChange}
                value={value}
              />
            )}
            name='initialBalance'
            control={control}
          />
        </div>
      </div>
      <div className='flex flex-col gap-3'>
        <Input
          autoFocus={Boolean(onCancel)}
          type='text'
          placeholder='Account name'
          error={errors.name?.message}
          {...register('name')}
        />
        <Controller
          name='type'
          control={control}
          render={({ field: { onChange, value } }) => (
            <Select
              error={errors.type?.message}
              value={value}
              onChange={onChange}
              placeholder='Type'
              options={[
                {
                  value: 'CHECKING',
                  label: 'Checking account',
                },
                {
                  value: 'INVESTMENT',
                  label: 'Investment',
                },
                {
                  value: 'CASH',
                  label: 'Cash',
                },
              ]}
            />
          )}
        />
        <Controller
          name='color'
          control={control}
          render={({ field: { onChange, value } }) => (
            <ColorsDropdownInput
              onChange={onChange}
              value={value}
              error={errors.color?.message}
            />
          )}
        />
      </div>
      <div className='mt-4 flex flex-wrap justify-end gap-2'>
        {onCancel && <Button type='button' variant='ghost' disabled={isPending} onClick={onCancel}>Back to chat</Button>}
        <Button isPending={isPending} disabled={isPending} type='submit' aria-label='Create account' className={onCancel ? '' : 'w-full'}>
          Create account
        </Button>
      </div>
    </form>
  );
}
