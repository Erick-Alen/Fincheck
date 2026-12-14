import { useAuth } from '@/app/hooks/useAuth';
import { DropdownMenu as DDM } from './Dropdown';
import { ExitIcon } from '@radix-ui/react-icons';

export const UserMenu = () => {
  const { signOut, user } = useAuth();
  return (
    <DDM.Root>
      <DDM.Trigger>
        <button type='button' aria-label='Account menu' className='bg-teal-50 rounded-full w-10 h-10 flex items-center justify-center'>
          <span className='text-sm tracking-[-0.5px] text-teal-900 font-medium'>
            {user?.name.slice(0,2).toUpperCase()}
          </span>
        </button>
      </DDM.Trigger>

      <DDM.PortalContent className='w-28 cursor-pointer outline-none'>
        <DDM.Item onClick={signOut} className='flex items-center justify-between outline-none'>
          Sign out
          <ExitIcon />
        </DDM.Item>
      </DDM.PortalContent>
    </DDM.Root>
  );
};
