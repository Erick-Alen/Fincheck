import { useState } from 'react';
import { useAuth } from '@/app/hooks/useAuth';
import { ConnectedAccountsModal } from './ConnectedAccountsModal';
import { DeleteAccountModal } from './DeleteAccountModal';
import { DropdownMenu as DDM } from './Dropdown';
import { ExitIcon, Link2Icon, TrashIcon } from '@radix-ui/react-icons';

export const UserMenu = () => {
  const { signOut, user } = useAuth();
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  return (
    <div className='flex items-center gap-2'>
      {user?.name && (
        <span className='hidden sm:inline text-sm font-medium text-gray-700 dark:text-gray-300 tracking-[-0.5px]'>
          {user.name}
        </span>
      )}
      <DDM.Root>
        <DDM.Trigger>
          <button
            type='button'
            aria-label='Account menu'
            className='bg-teal-50 dark:bg-teal-900/40 rounded-full w-10 h-10 flex items-center justify-center border border-transparent dark:border-teal-800/60'
          >
            <span className='text-sm tracking-[-0.5px] text-teal-900 dark:text-teal-300 font-medium'>
              {user?.name.slice(0,2).toUpperCase()}
            </span>
          </button>
        </DDM.Trigger>

        <DDM.PortalContent className='w-48 cursor-pointer outline-none'>
          <DDM.Item onClick={() => setConnectionsOpen(true)} className='flex items-center justify-between outline-none'>
            Connected accounts
            <Link2Icon />
          </DDM.Item>
          <DDM.Item onClick={() => setDeleteOpen(true)} className='flex items-center justify-between outline-none text-red-700 dark:text-red-400'>
            Delete account
            <TrashIcon />
          </DDM.Item>
          <DDM.Item onClick={signOut} className='flex items-center justify-between outline-none'>
            Sign out
            <ExitIcon />
          </DDM.Item>
        </DDM.PortalContent>
      </DDM.Root>
      {connectionsOpen && (
        <ConnectedAccountsModal open={connectionsOpen} onClose={() => setConnectionsOpen(false)} />
      )}
      {deleteOpen && (
        <DeleteAccountModal open={deleteOpen} onClose={() => setDeleteOpen(false)} />
      )}
    </div>
  );
};
