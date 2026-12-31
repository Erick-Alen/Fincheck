import { useState } from 'react';
import { cn } from '@/app/utils/cn';
import { Logo } from '@/view/components/Logo';
import { PendingDeletionBanner } from '@/view/components/PendingDeletionBanner';
import { ThemeToggle } from '@/view/components/ThemeToggle';
import { UserMenu } from '@/view/components/UserMenu';
import { Accounts } from './components/Accounts';
import { AnalyticsDashboard } from './components/Analytics';
import { Transactions } from './components/Transactions/index.tsx';
import {
  DashboardContext,
  DashboardProvider,
} from './components/DashboardContext/index.tsx';
import { Fab } from './components/Fab/index.tsx';
import { NewAccountModal } from './modals/NewAccountModal/index.tsx';
import { NewTransactionModal } from './modals/NewTransactionModal/index.tsx';
import { EditAccountModal } from './modals/EditAccountModal/index.tsx';

type DashboardTab = 'overview' | 'analytics';

const Dashboard = () => {
  const [activeTab, setActiveTab] = useState<DashboardTab>('overview');

  return (
    <DashboardProvider>
      <DashboardContext.Consumer>
        {({ accountBeingEdited, isNewTransactionModalOpen }) => (
          <div className='h-full p-4 md:px-8 md:pb-16 md:pt-6 flex flex-col gap-4'>
            <header className='min-h-[2.5rem] flex flex-wrap items-center justify-between gap-3'>
              <div className='flex items-center gap-4'>
                <Logo className='h-6 text-teal-900 dark:text-teal-400' />
                <nav
                  aria-label='Dashboard views'
                  className='flex items-center gap-1 bg-gray-100 dark:bg-gray-900 p-1 rounded-xl border border-gray-200 dark:border-gray-800'
                >
                  <button
                    type='button'
                    aria-pressed={activeTab === 'overview'}
                    onClick={() => setActiveTab('overview')}
                    className={cn(
                      'px-3 py-1 text-xs font-semibold rounded-lg transition-colors',
                      activeTab === 'overview'
                        ? 'bg-teal-900 dark:bg-teal-600 text-white'
                        : 'text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-800',
                    )}
                  >
                    Overview
                  </button>
                  <button
                    type='button'
                    aria-pressed={activeTab === 'analytics'}
                    onClick={() => setActiveTab('analytics')}
                    className={cn(
                      'px-3 py-1 text-xs font-semibold rounded-lg transition-colors',
                      activeTab === 'analytics'
                        ? 'bg-teal-900 dark:bg-teal-600 text-white'
                        : 'text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-800',
                    )}
                  >
                    Analytics
                  </button>
                </nav>
              </div>
              <div className='flex items-center gap-2'>
                <ThemeToggle />
                <UserMenu />
              </div>
            </header>

            <PendingDeletionBanner />

            {activeTab === 'overview' ? (
              <main className='flex-1 flex flex-col md:flex-row gap-4 max-h-full'>
                <div className='w-full md:w-1/2'>
                  <Accounts />
                </div>

                <div className='w-full md:w-1/2'>
                  <Transactions />
                </div>
              </main>
            ) : (
              <main className='flex-1 overflow-y-auto'>
                <AnalyticsDashboard />
              </main>
            )}

            <Fab />
            <NewAccountModal />
            {isNewTransactionModalOpen && <NewTransactionModal />}
            {accountBeingEdited && <EditAccountModal />}
          </div>
        )}
      </DashboardContext.Consumer>
    </DashboardProvider>
  );
};
export default Dashboard;
