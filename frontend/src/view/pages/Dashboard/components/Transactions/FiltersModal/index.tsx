import { cn } from '@/app/utils/cn';
import { Button } from '@/view/components/Button';
import { Modal } from '@/view/components/Modal';
import { ChevronLeftIcon, ChevronRightIcon } from '@radix-ui/react-icons';
import { FC } from 'react';
import { useFiltersModal } from './useFiltersModalController';
import { BankAccount } from '@/app/entities/BankAccount';

type FiltersModalProps = {
  open: boolean;
  onClose?: () => void;
  onApplyFilters: (filters: {
    bankAccountId: string | undefined;
    year: number;
  }) => void;
};

export const FiltersModal: FC<FiltersModalProps> = ({
  onClose,
  open,
  onApplyFilters,
}) => {
  const {
    handleSelectionBankAccountId,
    selectedBankAccountId,
    selectedYear,
    handleChangeYear,
    accounts,
  } = useFiltersModal();
  return (
    <Modal open={open} onClose={onClose} title='Filters'>
      <div>
        <span className='text-lg font-bold tracking-[-1px] mt-2 text-gray-800 dark:text-gray-100'>
          Account
        </span>
        <div className='mt-2 space-y-2'>
          {accounts.map((account: BankAccount) => (
            <button
              key={account.id}
              onClick={() => handleSelectionBankAccountId(account.id)}
              className={cn(
                'p-2 rounded-2xl w-full text-left text-gray-800 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors',
                selectedBankAccountId === account.id && '!bg-gray-200 dark:!bg-gray-800'
              )}
            >
              {account.name}
            </button>
          ))}
        </div>
      </div>

      <div className='mt-10 text-gray-800 dark:text-gray-100'>
        <span className='text-lg font-bold tracking-[-1px]'>Year</span>

        <div className='mt-2 w-52 flex items-center justify-between'>
          <button
            onClick={() => handleChangeYear(-1)}
            className='w-12 h-12 flex items-center justify-center'
          >
            <ChevronLeftIcon className='w-6 h-6' />
          </button>
          <span className='flex-1 text-center text-sm font-medium tracking-[-0.5px]'>
            {selectedYear}
          </span>
          <button
            onClick={() => handleChangeYear(1)}
            className='w-12 h-12 flex items-center justify-center'
          >
            <ChevronRightIcon className='w-6 h-6' />
          </button>
        </div>
      </div>
      <Button
        onClick={() =>
          onApplyFilters({
            bankAccountId: selectedBankAccountId,
            year: selectedYear,
          })
        }
        className='w-full mt-10'
      >
        Apply filters
      </Button>
    </Modal>
  );
};
