import { MONTHS } from '@/app/config/constants';
import { FilterIcon } from '@/view/components/icons/FilterIcon';
import { Swiper, SwiperSlide } from 'swiper/react';
import { SliderOption } from './SliderOption';
import { SliderNavigation } from './SliderNavigation';
import { useTransactionsController } from './useTransactionsController';
import { formatCurrency } from '@/app/utils/formatCurrency';
import { CategoryIcon } from '@/view/components/icons/categories/CategoryIcon';
import { cn } from '@/app/utils/cn';
import { useDashboard } from '../DashboardContext/useDashboardContext';
import { Spinner } from '@/view/components/Spinner';
import emptyStateImagef from '@/assets/images/empty-state.svg';
import { TransactionTypeDropdown } from './TransactionTypeDropdown';
import { FiltersModal } from './FiltersModal';
import { formatDate } from '@/app/utils/formatDate';
import { EditTransactionModal } from '../../modals/EditTransactionModal';
import React from 'react';
import { Transaction } from '@/app/entities/Transaction';

export const Transactions = () => {
  const {
    sliderState,
    setSliderState,
    transactions,
    isFiltersModalOpen,
    handleOpenFiltersModal,
    handleCloseFiltersModal,
    handleChangeFilters,
    filters,
    handleApplyFilters,
    isPending,
    isFetching,
    isEditModalOpen,
    handleOpenTransactionModal,
    handleCloseTransactionModal,
    transactionBeingEdited,
  } = useTransactionsController();
  const hasTransactions = transactions.length > 0;
  const { valuesVisible } = useDashboard();

  return (
    <div className='bg-gray-100 dark:bg-gray-900 rounded-2xl w-full h-full px-4 py-8 md:p-10 flex flex-col'>
      <FiltersModal
        onApplyFilters={handleApplyFilters}
        open={isFiltersModalOpen}
        onClose={handleCloseFiltersModal}
      />
      {isPending && (
        <div className='h-full w-full flex items-center justify-center'>
          <Spinner className='w-10 h-10' />
        </div>
      )}
      {!isPending && (
        <>
          <header>
            <Swiper
              spaceBetween={16}
              slidesPerView={3.2}
              initialSlide={filters.month}
              centeredSlides
              onSlideChange={(swiper) => {
                handleChangeFilters('month')(swiper.realIndex);
                setSliderState({
                  isBeginning: swiper.isBeginning,
                  isEnd: swiper.isEnd,
                });
              }}
            >
              <div
                slot='container-start'
                className='flex items-center justify-between'
              >
                <TransactionTypeDropdown
                  selectedType={filters.type}
                  onClick={handleChangeFilters('type')}
                />
                <div className='flex gap-4'>
                  <SliderNavigation
                    isBeginning={sliderState.isBeginning}
                    isEnd={sliderState.isEnd}
                  />
                  <button onClick={handleOpenFiltersModal} className='text-gray-800 dark:text-gray-200'>
                    <FilterIcon />
                  </button>
                </div>
              </div>
              <div className='mt-6 relative'>
                {MONTHS.map((month, index) => (
                  <SwiperSlide key={month}>
                    {({ isActive }) => (
                      <SliderOption
                        index={index}
                        isActive={isActive}
                        month={month}
                      />
                    )}
                  </SwiperSlide>
                ))}
              </div>
            </Swiper>
          </header>
          <div className='mt-4 space-y-2 flex-1 overflow-y-auto'>
            {isFetching && (
              <Spinner className='w-10 h-10 relative top-1/2 left-1/2' />
            )}

            {!hasTransactions && !isFetching && (
              <div className='w-full h-full flex flex-col items-center justify-center'>
                <img
                  src={emptyStateImagef}
                  alt='No transactions found'
                />
                <span className='font-medium text-gray-700 dark:text-gray-300'>
                  No transactions found
                </span>
              </div>
            )}

            {hasTransactions &&
              !isFetching &&
              transactions.map((transaction: Transaction) => (
                <React.Fragment key={transaction.id}>
                  <div
                    key={transaction.id}
                    className='bg-white dark:bg-gray-800 p-4 rounded-2xl flex items-center justify-between gap-4 cursor-pointer hover:shadow-xl transition-shadow'
                    role='button'
                    onClick={() => handleOpenTransactionModal(transaction)}
                  >
                    <div className='flex items-center gap-3 flex-1'>
                      <CategoryIcon
                        type={
                          transaction.type.toLowerCase() as 'income' | 'outcome'
                        }
                        category={transaction.category?.icon}
                      />
                      <div>
                        <strong className='font-bold tracking-[-0.5px] block text-gray-900 dark:text-gray-100'>
                          {transaction.name}
                        </strong>
                        <span className='text-sm text-gray-600 dark:text-gray-400'>
                          {formatDate(new Date(transaction.date))}
                        </span>
                      </div>
                    </div>
                    <span
                      className={cn(
                        'font-medium tracking-[-0.5px]',
                        transaction.type === 'INCOME' && 'text-green-800 dark:text-green-400',
                        transaction.type === 'OUTCOME' && 'text-red-800 dark:text-red-400',
                        !valuesVisible && 'blur-sm transition-all'
                      )}
                    >
                      {transaction.type === 'INCOME' ? '+' : '-'}
                      {formatCurrency(transaction.value)}
                    </span>
                  </div>
                </React.Fragment>
              ))}
              {transactionBeingEdited && (
                <EditTransactionModal
                  transaction={transactionBeingEdited}
                  open={isEditModalOpen}
                  onClose={handleCloseTransactionModal}
                />
              )}

          </div>
        </>
      )}
    </div>
  );
};
