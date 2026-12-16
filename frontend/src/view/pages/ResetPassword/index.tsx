import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import z from 'zod';
import { authService } from '@/app/services/authService';
import { routes } from '@/router/routes';
import { Button } from '../../components/Button';
import { Input } from '../../components/Input';

const schema = z
  .object({
    email: z.string().min(1, 'Email is required').email('Invalid email'),
    code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit recovery code'),
    password: z.string().min(8, 'Password must contain at least 8 characters'),
    confirmPassword: z.string().min(1, 'Confirm your new password'),
  })
  .refine(data => data.password === data.confirmPassword, {
    message: 'Passwords do not match',
    path: ['confirmPassword'],
  });

type FormData = z.infer<typeof schema>;

function parseLocationState(state: unknown): { email: string; infoMessage?: string } {
  if (state !== null && typeof state === 'object') {
    const email = 'email' in state && typeof state.email === 'string' ? state.email : '';
    const infoMessage = 'infoMessage' in state && typeof state.infoMessage === 'string' ? state.infoMessage : undefined;
    return { email, infoMessage };
  }
  return { email: '' };
}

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

const ResetPassword = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const initial = parseLocationState(location.state);
  const [apiError, setApiError] = useState<string | null>(null);

  const {
    handleSubmit,
    register,
    formState: { errors },
  } = useForm<FormData>({
    resolver: zodResolver(schema),
    defaultValues: {
      email: initial.email,
      code: '',
      password: '',
      confirmPassword: '',
    },
  });

  const { mutateAsync, isPending } = useMutation({
    mutationFn: authService.resetPassword,
  });

  const onSubmit = handleSubmit(async ({ email, code, password }) => {
    setApiError(null);
    try {
      const response = await mutateAsync({ email, code, password });
      navigate(routes.login, {
        state: { resetMessage: response.message },
      });
    } catch (error) {
      setApiError(extractApiError(error, 'Could not reset password. Try again.'));
    }
  });

  return (
    <>
      <header className='w-full flex flex-col items-center gap-4 text-center'>
        <h1 className='text-gray-900 dark:text-gray-100 text-2xl font-bold tracking-[-1px]'>
          Reset password
        </h1>
        <p className='space-x-2 tracking-[-0.5px]'>
          <span className='text-gray-700 dark:text-gray-400'>Need a new code?</span>
          <Link
            to={routes.forgotPassword}
            className='text-teal-900 dark:text-teal-400 font-medium tracking-[-0.5px]'
          >
            Request another code
          </Link>
        </p>
      </header>

      {initial.infoMessage && (
        <div
          role='status'
          className='mt-6 rounded-lg border border-teal-200 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/60 px-4 py-3 text-sm text-teal-900 dark:text-teal-200'
        >
          {initial.infoMessage}
        </div>
      )}

      {apiError && (
        <div
          role='alert'
          className='mt-4 rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/60 px-4 py-3 text-sm text-red-900 dark:text-red-300'
        >
          {apiError}
        </div>
      )}

      <form className='w-full flex flex-col gap-4 mt-8' onSubmit={onSubmit}>
        <Input
          {...register('email')}
          error={errors.email?.message}
          placeholder='Email'
          type='email'
        />
        <Input
          {...register('code')}
          error={errors.code?.message}
          placeholder='6-digit code'
          inputMode='numeric'
          maxLength={6}
        />
        <Input
          {...register('password')}
          error={errors.password?.message}
          placeholder='New password'
          type='password'
        />
        <Input
          {...register('confirmPassword')}
          error={errors.confirmPassword?.message}
          placeholder='Confirm new password'
          type='password'
        />
        <Button
          isPending={isPending}
          type='submit'
          className='bg-teal-900 mt-2 px-6'
        >
          Reset password
        </Button>
      </form>
    </>
  );
};

export default ResetPassword;
