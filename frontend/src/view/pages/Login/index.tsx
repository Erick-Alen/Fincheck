import { Link, useLocation } from 'react-router-dom';
import { routes } from '@/router/routes';
import { Button } from '../../components/Button';
import { Input } from '../../components/Input';
import { useLoginController } from './useLoginController';

function extractResetMessage(state: unknown): string | undefined {
  if (state !== null && typeof state === 'object' && 'resetMessage' in state && typeof state.resetMessage === 'string') {
    return state.resetMessage;
  }
  return undefined;
}

const Login = () => {
  const { onSubmit, register, errors, isPending } = useLoginController();
  const location = useLocation();
  const resetMessage = extractResetMessage(location.state);

  return (
    <>
      <header className='w-full flex flex-col items-center gap-4 text-center'>
        <h1 className='text-gray-900 dark:text-gray-100 text-2xl font-bold tracking-[-1px]'>
          Sign in
        </h1>
        <p className='space-x-2 tracking-[-0.5px]'>
          <span className='text-gray-700 dark:text-gray-400'>New here?</span>
          <Link
            to={routes.register}
            className='text-teal-900 dark:text-teal-400 font-medium tracking-[-0.5px]'
          >
            Create an account
          </Link>
        </p>
      </header>
      {resetMessage && (
        <div
          role='status'
          className='mt-6 rounded-lg border border-teal-200 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/60 px-4 py-3 text-sm text-teal-900 dark:text-teal-200'
        >
          {resetMessage}
        </div>
      )}
      <form className='w-full flex flex-col gap-4 mt-10' onSubmit={onSubmit}>
        <Input
          {...register('email')}
          error={errors.email?.message}
          placeholder='Email'
          type='email'
        />
        <Input
          {...register('password')}
          error={errors.password?.message}
          placeholder='Password'
          type='password'
        />
        <div className='flex justify-end'>
          <Link
            to={routes.forgotPassword}
            className='text-sm font-medium text-teal-900 dark:text-teal-400 tracking-[-0.5px]'
          >
            Forgot password?
          </Link>
        </div>
        <Button
          isPending={isPending}
          type='submit'
          className='bg-teal-900 mt-2 px-6'
        >
          Sign in
        </Button>
      </form>
    </>
  );
};

export default Login;
