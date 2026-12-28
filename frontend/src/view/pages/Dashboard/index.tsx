import { Logo } from '@/view/components/Logo';
import { PendingDeletionBanner } from '@/view/components/PendingDeletionBanner';
import { ThemeToggle } from '@/view/components/ThemeToggle';
import { UserMenu } from '@/view/components/UserMenu';
import { Accounts } from './components/Accounts';
import { Transactions } from './components/Transactions/index.tsx';
import {
  DashboardContext,
  DashboardProvider,
} from './components/DashboardContext/index.tsx';
import { Fab } from './components/Fab/index.tsx';
import { NewAccountModal } from './modals/NewAccountModal/index.tsx';
import { NewTransactionModal } from './modals/NewTransactionModal/index.tsx';
import { EditAccountModal } from './modals/EditAccountModal/index.tsx';

const Dashboard = () => {
  return (
    <DashboardProvider>
      <DashboardContext.Consumer>
        {({ accountBeingEdited, isNewTransactionModalOpen }) => (
          <div className='h-full p-4 md:px-8 md:pb-16 md:pt-6 flex flex-col gap-4'>
            <header className='h-10 flex items-center justify-between'>
              <Logo className='h-6 text-teal-900 dark:text-teal-400' />
              <div className='flex items-center gap-2'>
                <ThemeToggle />
                <UserMenu />
              </div>
            </header>

            <PendingDeletionBanner />

            <main className='flex-1 flex flex-col md:flex-row gap-4 max-h-full'>
              <div className='w-full md:w-1/2'>
                <Accounts />
              </div>

              <div className='w-full md:w-1/2'>
                <Transactions />
              </div>
            </main>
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
