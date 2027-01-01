import { DropdownMenu } from '@/view/components/Dropdown';
import { BankAccountIcon } from '@/view/components/icons/BankAccountIcon';
import { CategoryIcon } from '@/view/components/icons/categories/CategoryIcon';
import { ChatBubbleIcon, PlusIcon, UploadIcon } from '@radix-ui/react-icons';
import { useRef, useState } from 'react';
import { ExpenseChat } from '../ExpenseChat';
import { StatementImportDialog } from '../StatementImport';
import { useDashboard } from '../DashboardContext/useDashboardContext';

export const Fab = () => {
  const { openNewAccountModal, openNewTransactionModal } = useDashboard();
  const [chatOpen, setChatOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <div className='fixed right-4 bottom-4'>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>
          <button ref={trigger} aria-label='Create a transaction or account' className='flex justify-center items-center bg-teal-900 text-white w-12 h-12 rounded-full'>
            <PlusIcon className=' w-6 h-6 ' />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.PortalContent className='min-w-44 p-1'>
          <DropdownMenu.Item className='gap-2 px-3 py-2 [&>svg]:h-10 [&>svg]:w-10 [&>svg]:shrink-0' onClick={() => openNewTransactionModal('OUTCOME')}>
            <CategoryIcon type='outcome' />
            New Expense
          </DropdownMenu.Item>
          <DropdownMenu.Item className='gap-2 px-3 py-2 [&>svg]:h-10 [&>svg]:w-10 [&>svg]:shrink-0' onClick={() => openNewTransactionModal('INCOME')}>
            <CategoryIcon type='income' />
            New Income
          </DropdownMenu.Item>
          <DropdownMenu.Item className='gap-2 px-3 py-2 [&>svg]:h-10 [&>svg]:w-10 [&>svg]:shrink-0' onClick={() => setChatOpen(true)}>
            <span aria-hidden='true' className='grid h-10 w-10 shrink-0 place-items-center rounded-full bg-teal-50 dark:bg-teal-900/40 text-teal-800 dark:text-teal-300'>
              <ChatBubbleIcon className='h-5 w-5' />
            </span>
            Fincheck chat
          </DropdownMenu.Item>
          <DropdownMenu.Item className='gap-2 px-3 py-2 [&>svg]:h-10 [&>svg]:w-10 [&>svg]:shrink-0' onClick={() => setImportOpen(true)}>
            <span aria-hidden='true' className='grid h-10 w-10 shrink-0 place-items-center rounded-full bg-teal-50 dark:bg-teal-900/40 text-teal-800 dark:text-teal-300'>
              <UploadIcon className='h-5 w-5' />
            </span>
            Import statement
          </DropdownMenu.Item>
          <DropdownMenu.Item className='gap-2 px-3 py-2 [&>svg]:h-10 [&>svg]:w-10 [&>svg]:shrink-0' onClick={openNewAccountModal}>
            <BankAccountIcon />
            New Account
          </DropdownMenu.Item>
        </DropdownMenu.PortalContent>
      </DropdownMenu.Root>
      <ExpenseChat open={chatOpen} onOpenChange={setChatOpen} returnFocusRef={trigger} />
      <StatementImportDialog open={importOpen} onOpenChange={setImportOpen} returnFocusRef={trigger} />
    </div>
  );
};
