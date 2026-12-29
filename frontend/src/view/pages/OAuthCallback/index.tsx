import { isAxiosError } from 'axios';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useAuth } from '@/app/hooks/useAuth';
import { authService } from '@/app/services/authService';
import type { OAuthProviderSlug } from '@/app/services/authService/providers';
import { routes } from '@/router/routes';
import { Spinner } from '@/view/components/Spinner';

function extractOAuthError(error: unknown, fallback: string): string {
  if (isAxiosError(error)) {
    const data: unknown = error.response?.data;
    if (data !== null && typeof data === 'object') {
      if ('message' in data) {
        if (typeof data.message === 'string') return data.message;
        if (Array.isArray(data.message) && typeof data.message[0] === 'string') {
          return data.message[0];
        }
      }
      if ('code' in data && data.code === 'OAUTH_ACCOUNT_EXISTS') {
        return 'An account with this email already exists. Sign in with your password or an email code, then connect this provider from Connected accounts.';
      }
    }
  }
  return fallback;
}

const OAuthCallback = () => {
  const { provider } = useParams<{ provider: string }>();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { signIn } = useAuth();
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);
  const isPathLink = location.pathname.endsWith('/link');
  const isLinkMode = isPathLink || searchParams.get('mode') === 'link';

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
    if (isLinkMode) {
      const redirectUri = isPathLink
        ? `${window.location.origin}/oauth/callback/${slug}/link`
        : `${window.location.origin}/oauth/callback/${slug}?mode=link`;
      authService
        .completeOAuthLink(slug, { code, state, redirectUri })
        .then(() => navigate(routes.dashboard, { replace: true }))
        .catch(err => setError(extractOAuthError(err, 'Could not link social account. Try again.')));
      return;
    }

    const redirectUri = `${window.location.origin}/oauth/callback/${slug}`;
    authService
      .completeOAuth(slug, { code, state, redirectUri })
      .then(({ accessToken }) => {
        signIn(accessToken);
        navigate(routes.dashboard, { replace: true });
      })
      .catch(err => setError(extractOAuthError(err, 'Could not complete social sign-in. Try again.')));
  }, [isLinkMode, isPathLink, navigate, provider, searchParams, signIn]);

  if (error) {
    return (
      <div className='flex flex-col items-center gap-4 text-center'>
        <h1 className='text-gray-900 dark:text-gray-100 text-2xl font-bold tracking-[-1px]'>
          {isLinkMode ? 'Account linking failed' : 'Sign-in failed'}
        </h1>
        <div
          role='alert'
          className='w-full rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/60 px-4 py-3 text-sm text-red-900 dark:text-red-300'
        >
          {error}
        </div>
        <Link
          to={isLinkMode ? routes.dashboard : routes.login}
          className='text-teal-900 dark:text-teal-400 font-medium tracking-[-0.5px]'
        >
          {isLinkMode ? 'Back to dashboard' : 'Back to sign in'}
        </Link>
      </div>
    );
  }

  return (
    <div className='flex flex-col items-center gap-4 text-center'>
      <Spinner className='w-8 h-8' />
      <p className='text-sm text-gray-700 dark:text-gray-300'>
        {isLinkMode ? 'Linking account…' : 'Completing sign-in…'}
      </p>
    </div>
  );
};

export default OAuthCallback;
