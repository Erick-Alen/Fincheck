import { Outlet } from 'react-router-dom';
import illustration from '../../assets/images/login.png';
// import bankCard from '../../assets/images/bank-card-double.png';
import { Logo } from '../components/Logo';
import { ThemeToggle } from '../components/ThemeToggle';

const AuthLayout = () => {
  // mobile first concept applied in the components

  return (
    <div className='flex h-full w-full'>
      <div className='w-full lg:w-1/2 h-full flex flex-col items-center justify-center gap-16 relative'>
        <div className='absolute top-6 right-6'>
          <ThemeToggle />
        </div>
        <Logo className='h-6 text-gray-500 dark:text-gray-400' />
        <div className=' w-full max-w-[504px] px-8'>
          <Outlet />
        </div>
      </div>

      <div className='hidden w-1/2 h-full justify-center items-center p-8 relative lg:flex'>
        <img
          src={illustration}
          className=' object-cover w-full h-full max-w-[500px] max-h-[960px] select-none rounded-[32px] '
        />
        <div className='bottom-8 absolute max-w-[500px] bg-white dark:bg-gray-900 rounded-b-[32px] px-10 py-5 '>
          <Logo className='text-teal-900 dark:text-teal-400 h-8' />
          <p className='font-medium text-md text-gray-700 dark:text-gray-300 mt-2'>
            Track your accounts, income, and expenses in one place.
          </p>
        </div>
      </div>
    </div>
  );
};

export default AuthLayout;
