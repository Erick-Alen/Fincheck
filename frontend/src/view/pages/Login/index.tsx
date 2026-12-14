import { Link } from 'react-router-dom';
import { Input } from '../../components/Input';
import { Button } from '../../components/Button';
import { useLoginController } from './useLoginController';
import { routes } from '@/router/routes';

const Login = () => {
  const { onSubmit, register, errors, isPending } = useLoginController();
  return (
    <>
      <header className='w-full flex flex-col items-center gap-4 text-center'>
        <h1 className='text-gray-900 text-2xl font-bold tracking-[-1px]'>
          Sign in
        </h1>
        <p className='space-x-2 tracking-[-0.5px]'>
          <span className='text-gray-700'>New here?</span>
          <Link
            to={routes.register}
            className='text-teal-900 font-medium tracking-[-0.5px]'
          >
            Create an account
          </Link>
        </p>
      </header>
      <form className='w-full flex flex-col gap-4 mt-16' onSubmit={onSubmit}>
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
          Sign in
        </Button>
      </form>
    </>
  );
};

export default Login;
