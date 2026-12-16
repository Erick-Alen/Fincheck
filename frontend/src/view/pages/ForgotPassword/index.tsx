import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link, useNavigate } from 'react-router-dom';
import z from 'zod';
import { authService } from '@/app/services/authService';
import { routes } from '@/router/routes';
import { Button } from '../../components/Button';
import { Input } from '../../components/Input';

const schema = z.object({
  email: z.string().min(1, 'Email is required').email('Invalid email'),
});

type FormData = z.infer<typeof schema>;

function extractApiError(error: unknown, fallback: string): string {
  if (isAxiosError(error)) {
    const data: unknown = error.response?.data;
    if (data !== null && typeof data === 'object' && 'message' in data) {
      if (typeof data.message === 'string') return data.message;
      if (Array.isArray(data.message) && typeof data.message[0] === 'string') {
        return data.message[0];
      }
    }
  }
  return fallback;
}

const ForgotPassword = () => {
  const navigate = useNavigate();
  const [apiError, setApiError] = useState<string | null>(null);
  const {
    handleSubmit,
    register,
    formState: { errors },
  } = useForm<FormData>({
    resolver: zodResolver(schema),
  });

  const { mutateAsync, isPending } = useMutation({
    mutationFn: authService.forgotPassword,
  });

  const onSubmit = handleSubmit(async data => {
    setApiError(null);
    try {
      const response = await mutateAsync(data);
      navigate(routes.resetPassword, {
        state: { email: data.email, infoMessage: response.message },
      });
    } catch (error) {
      setApiError(extractApiError(error, 'Could not request recovery code. Try again.'));
    }
  });

  return (
    <>
      <header className='w-full flex flex-col items-center gap-4 text-center'>
        <h1 className='text-gray-900 dark:text-gray-100 text-2xl font-bold tracking-[-1px]'>
          Recover password
        </h1>
        <p className='space-x-2 tracking-[-0.5px]'>
          <span className='text-gray-700 dark:text-gray-400'>Remembered your password?</span>
          <Link
            to={routes.login}
            className='text-teal-900 dark:text-teal-400 font-medium tracking-[-0.5px]'
          >
            Sign in
          </Link>
        </p>
      </header>

      {apiError && (
        <div
          role='alert'
          className='mt-6 rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/60 px-4 py-3 text-sm text-red-900 dark:text-red-300'
        >
          {apiError}
        </div>
      )}

      <form className='w-full flex flex-col gap-4 mt-10' onSubmit={onSubmit}>
        <Input
          {...register('email')}
          error={errors.email?.message}
          placeholder='Email'
          type='email'
        />
        <Button
          isPending={isPending}
          type='submit'
          className='bg-teal-900 mt-2 px-6'
        >
          Send recovery code
        </Button>
      </form>
    </>
  );
};

export default ForgotPassword;
