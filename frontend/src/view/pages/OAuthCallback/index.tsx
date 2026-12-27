import { useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useAuth } from '@/app/hooks/useAuth';
import { authService } from '@/app/services/authService';
import type { OAuthProviderSlug } from '@/app/services/authService/providers';
import { routes } from '@/router/routes';
import { Spinner } from '@/view/components/Spinner';

const OAuthCallback = () => {
  const { provider } = useParams<{ provider: string }>();
  const [searchParams] = useSearchParams();
  const { signIn } = useAuth();
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    const oauthError = searchParams.get('error_description') ?? searchParams.get('error');
    if (oauthError) {
      setError(oauthError);
      return;
    }

    const code = searchParams.get('code');
    const state = searchParams.get('state');
    if ((provider !== 'google' && provider !== 'microsoft') || !code || !state) {
      setError('Missing OAuth authorization code or state.');
      return;
    }

    const slug: OAuthProviderSlug = provider;
    const redirectUri = `${window.location.origin}/oauth/callback/${slug}`;
    authService
      .completeOAuth(slug, { code, state, redirectUri })
      .then(({ accessToken }) => signIn(accessToken))
      .catch(() => setError('Could not complete social sign-in. Try again.'));
  }, [provider, searchParams, signIn]);

  if (error) {
    return (
      <div className='flex flex-col items-center gap-4 text-center'>
        <h1 className='text-gray-900 dark:text-gray-100 text-2xl font-bold tracking-[-1px]'>
          Sign-in failed
        </h1>
        <div
          role='alert'
          className='w-full rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/60 px-4 py-3 text-sm text-red-900 dark:text-red-300'
        >
          {error}
        </div>
        <Link
          to={routes.login}
          className='text-teal-900 dark:text-teal-400 font-medium tracking-[-0.5px]'
        >
          Back to sign in
        </Link>
      </div>
    );
  }

  return (
    <div className='flex flex-col items-center gap-4 text-center'>
      <Spinner className='w-8 h-8' />
      <p className='text-sm text-gray-700 dark:text-gray-300'>
        Completing sign-in…
      </p>
    </div>
  );
};

export default OAuthCallback;
