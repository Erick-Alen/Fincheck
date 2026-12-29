import { useMutation, useQuery } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '@/app/hooks/useAuth';
import { authService } from '@/app/services/authService';
import type { OAuthProviderSlug } from '@/app/services/authService/providers';
import { routes } from '@/router/routes';
import { Button } from '../../components/Button';
import { EmailVerificationStep } from '../../components/EmailVerificationStep';
import { Input } from '../../components/Input';
import { ProviderIcon } from '../../components/ProviderIcon';
import { useLoginController } from './useLoginController';

function extractResetMessage(state: unknown): string | undefined {
  if (state !== null && typeof state === 'object' && 'resetMessage' in state) {
    return typeof state.resetMessage === 'string' ? state.resetMessage : undefined;
  }
  return undefined;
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

const PROVIDER_LABELS: Record<OAuthProviderSlug, string> = {
  google: 'Continue with Google',
  microsoft: 'Continue with Microsoft',
};

const Login = () => {
  const {
    onSubmit,
    register,
    errors,
    isPending,
    pendingVerification,
    clearPendingVerification,
  } = useLoginController();
  const { signIn } = useAuth();
  const location = useLocation();
  const resetMessage = extractResetMessage(location.state);

  const [authMode, setAuthMode] = useState<'password' | 'otp'>('password');
  const [otpEmail, setOtpEmail] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpRequested, setOtpRequested] = useState(false);
  const [otpStatus, setOtpStatus] = useState<string | null>(null);
  const [socialError, setSocialError] = useState<string | null>(null);
  const [startingProvider, setStartingProvider] = useState<OAuthProviderSlug | null>(null);

  const { data: providers } = useQuery({
    queryKey: ['auth-providers'],
    queryFn: authService.getProviders,
    staleTime: 60_000,
    retry: false,
  });

  const requestOtpMutation = useMutation({
    mutationFn: authService.requestEmailOtp,
  });

  const verifyOtpMutation = useMutation({
    mutationFn: authService.verifyEmailOtp,
  });

  const handleOAuthStart = async (provider: OAuthProviderSlug) => {
    setSocialError(null);
    setStartingProvider(provider);
    try {
      const redirectUri = `${window.location.origin}/oauth/callback/${provider}`;
      const { authorizationUrl } = await authService.startOAuth(provider, redirectUri);
      window.location.assign(authorizationUrl);
    } catch (error) {
      setSocialError(extractApiError(error, 'Could not start social sign-in. Try again.'));
      setStartingProvider(null);
    }
  };

  const handleOtpRequest = async (event: React.FormEvent) => {
    event.preventDefault();
    setSocialError(null);
    setOtpStatus(null);
    try {
      const { message } = await requestOtpMutation.mutateAsync({ email: otpEmail.trim() });
      setOtpRequested(true);
      setOtpStatus(message);
    } catch (error) {
      setSocialError(extractApiError(error, 'Could not send sign-in code. Try again.'));
    }
  };

  const handleOtpVerify = async (event: React.FormEvent) => {
    event.preventDefault();
    setSocialError(null);
    try {
      const { accessToken } = await verifyOtpMutation.mutateAsync({
        email: otpEmail.trim(),
        code: otpCode.trim(),
      });
      signIn(accessToken);
    } catch (error) {
      setSocialError(extractApiError(error, 'Invalid or expired sign-in code.'));
    }
  };

  const oauthProviders = providers?.oauth ?? [];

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
      {otpStatus && (
        <div
          role='status'
          className='mt-6 rounded-lg border border-teal-200 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/60 px-4 py-3 text-sm text-teal-900 dark:text-teal-200'
        >
          {otpStatus}
        </div>
      )}
      {socialError && (
        <div
          role='alert'
          className='mt-6 rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/60 px-4 py-3 text-sm text-red-900 dark:text-red-300'
        >
          {socialError}
        </div>
      )}

      {authMode === 'password' ? (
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
      ) : (
        <form
          className='w-full flex flex-col gap-4 mt-10'
          onSubmit={otpRequested ? handleOtpVerify : handleOtpRequest}
        >
          <Input
            name='otpEmail'
            value={otpEmail}
            onChange={event => setOtpEmail(event.target.value)}
            placeholder='Email'
            type='email'
            required
          />
          {otpRequested && (
            <Input
              name='otpCode'
              value={otpCode}
              onChange={event => setOtpCode(event.target.value)}
              placeholder='6-digit sign-in code'
              inputMode='numeric'
              maxLength={6}
              required
            />
          )}
          <Button
            isPending={requestOtpMutation.isPending || verifyOtpMutation.isPending}
            type='submit'
            className='bg-teal-900 mt-2 px-6'
          >
            {otpRequested ? 'Verify code' : 'Send sign-in code'}
          </Button>
        </form>
      )}

      <div className='mt-4 flex flex-col gap-3'>
        <button
          type='button'
          onClick={() => {
            setSocialError(null);
            setOtpStatus(null);
            setOtpRequested(false);
            setAuthMode(previous => (previous === 'password' ? 'otp' : 'password'));
          }}
          className='text-sm font-medium text-teal-900 dark:text-teal-400 tracking-[-0.5px] text-center'
        >
          {authMode === 'password' ? 'Sign in with email code' : 'Use password instead'}
        </button>

        {oauthProviders.length > 0 && (
          <div className='flex flex-col gap-2 pt-2 border-t border-gray-200 dark:border-gray-800'>
            {oauthProviders.map(provider => (
              <Button
                key={provider}
                type='button'
                variant='ghost'
                isPending={startingProvider === provider}
                disabled={Boolean(startingProvider && startingProvider !== provider)}
                onClick={() => void handleOAuthStart(provider)}
                className='w-full gap-2.5'
              >
                <ProviderIcon provider={provider} />
                <span>{PROVIDER_LABELS[provider]}</span>
              </Button>
            ))}
          </div>
        )}
      </div>
    </>
  );
};

export default Login;
