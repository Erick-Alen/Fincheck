import { Link } from 'react-router-dom';
import { routes } from '@/router/routes';
import { Button } from '../../components/Button';
import { EmailVerificationStep } from '../../components/EmailVerificationStep';
import { Input } from '../../components/Input';
import { useRegisterController } from './useRegisterController';

const Register = () => {
  const {
    errors,
    onSubmit,
    register,
    isPending,
    pendingVerification,
    clearPendingVerification,
  } = useRegisterController();

  if (pendingVerification) {
    return (
      <EmailVerificationStep
        email={pendingVerification.email}
        password={pendingVerification.password}
        onBack={clearPendingVerification}
      />
    );
  }

  return (
    <>
      <header className='w-full flex flex-col items-center gap-4 text-center'>
        <h1 className='text-gray-900 dark:text-gray-100 text-2xl font-bold tracking-[-1px]'>
          Create your account
        </h1>
        <p className='space-x-2 tracking-[-0.5px]'>
          <span className='text-gray-700 dark:text-gray-400'>Already have an account?</span>
          <Link
            to={routes.login}
            className='text-teal-900 dark:text-teal-400 font-medium tracking-[-0.5px]'
          >
            Sign in
          </Link>
        </p>
      </header>
      <form
        onSubmit={onSubmit}
        className='w-full flex flex-col gap-4 mt-16'
        action='submit'
      >
        <Input
          {...register('name')}
          error={errors.name?.message}
          placeholder='Name'
        />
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
        <Button
          isPending={isPending}
          type='submit'
          className='bg-teal-900 mt-2 px-6'
        >
          Create account
        </Button>
      </form>
    </>
  );
};

export default Register;
