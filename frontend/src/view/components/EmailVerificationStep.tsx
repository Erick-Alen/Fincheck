import { useMutation } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { useState } from 'react';
import toast from 'react-hot-toast';
import { useAuth } from '@/app/hooks/useAuth';
import { authService } from '@/app/services/authService';
import { Button } from './Button';
import { Input } from './Input';

export interface EmailVerificationStepProps {
  email: string;
  password: string;
  onBack?: () => void;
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

export function EmailVerificationStep({ email, password, onBack }: EmailVerificationStepProps) {
  const { signIn } = useAuth();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(
    `We sent a 6-digit verification code to ${email}.`,
  );

  const verifyMutation = useMutation({
    mutationFn: authService.verifyEmail,
  });

  const resendMutation = useMutation({
    mutationFn: authService.requestEmailOtp,
  });

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    try {
      const { accessToken } = await verifyMutation.mutateAsync({
        email,
        code: code.trim(),
        password,
      });
      signIn(accessToken);
      toast.success('Email verified!');
    } catch (err) {
      setError(extractApiError(err, 'Invalid or expired verification code.'));
    }
  };

  const handleResend = async () => {
    setError(null);
    try {
      const { message } = await resendMutation.mutateAsync({ email });
      setStatusMessage(message);
    } catch (err) {
      setError(extractApiError(err, 'Could not resend verification code. Try again.'));
    }
  };

  return (
    <>
      <header className='w-full flex flex-col items-center gap-3 text-center'>
        <h1 className='text-gray-900 dark:text-gray-100 text-2xl font-bold tracking-[-1px]'>
          Verify your email
        </h1>
        <p className='text-sm text-gray-700 dark:text-gray-400'>
          Enter the 6-digit code sent to <span className='font-medium'>{email}</span> to finish signing in.
        </p>
      </header>

      {statusMessage && (
        <div
          role='status'
          className='mt-6 rounded-lg border border-teal-200 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/60 px-4 py-3 text-sm text-teal-900 dark:text-teal-200'
        >
          {statusMessage}
        </div>
      )}

      {error && (
        <div
          role='alert'
          className='mt-6 rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/60 px-4 py-3 text-sm text-red-900 dark:text-red-300'
        >
          {error}
        </div>
      )}

      <form onSubmit={handleSubmit} className='w-full flex flex-col gap-4 mt-8'>
        <Input
          name='verificationCode'
          value={code}
          onChange={event => setCode(event.target.value)}
          placeholder='6-digit verification code'
          inputMode='numeric'
          maxLength={6}
          required
        />
        <Button
          type='submit'
          isPending={verifyMutation.isPending}
          className='bg-teal-900 mt-2 px-6'
        >
          Verify email
        </Button>
      </form>

      <div className='mt-4 flex flex-col items-center gap-2'>
        <button
          type='button'
          disabled={resendMutation.isPending}
          onClick={() => void handleResend()}
          className='text-sm font-medium text-teal-900 dark:text-teal-400 tracking-[-0.5px] disabled:opacity-50'
        >
          Resend code
        </button>
        {onBack && (
          <button
            type='button'
            onClick={onBack}
            className='text-sm text-gray-600 dark:text-gray-400 tracking-[-0.5px]'
          >
            Back
          </button>
        )}
      </div>
    </>
  );
}
