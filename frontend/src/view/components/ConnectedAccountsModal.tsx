import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { useState } from 'react';
import { useAuth } from '@/app/hooks/useAuth';
import { authService } from '@/app/services/authService';
import type { OAuthProviderSlug } from '@/app/services/authService/providers';
import { usersService } from '@/app/services/usersService';
import { Button } from './Button';
import { Input } from './Input';
import { Modal } from './Modal';
import { ProviderIcon } from './ProviderIcon';

type ConnectedAccountsModalProps = {
  open: boolean;
  onClose: () => void;
};

const PROVIDER_LABELS: Record<OAuthProviderSlug, string> = {
  google: 'Google',
  microsoft: 'Microsoft',
};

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

export function ConnectedAccountsModal({ open, onClose }: ConnectedAccountsModalProps) {
  const { signIn } = useAuth();
  const queryClient = useQueryClient();
  const [password, setPassword] = useState('');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [linkingProvider, setLinkingProvider] = useState<OAuthProviderSlug | null>(null);

  const connectionsQuery = useQuery({
    queryKey: ['users', 'connections'],
    queryFn: usersService.getConnections,
    enabled: open,
  });

  const unlinkMutation = useMutation({
    mutationFn: usersService.unlinkConnection,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['users', 'connections'] });
    },
  });

  const passwordMutation = useMutation({
    mutationFn: usersService.setPassword,
    onSuccess: async res => {
      if (res?.accessToken) {
        signIn(res.accessToken);
      }
      await queryClient.invalidateQueries({ queryKey: ['users', 'connections'] });
    },
  });

  const data = connectionsQuery.data;
  const linkedSet = new Set(data?.linkedProviders.map(item => item.provider) ?? []);
  const allProviders = Array.from(
    new Set<OAuthProviderSlug>([
      'google',
      'microsoft',
      ...(data?.enabledProviders ?? []),
      ...(data?.linkedProviders.map(item => item.provider) ?? []),
    ]),
  );

  const handleConnect = async (provider: OAuthProviderSlug) => {
    setErrorMessage(null);
    setStatusMessage(null);
    setLinkingProvider(provider);
    try {
      const redirectUri = `${window.location.origin}/oauth/callback/${provider}/link`;
      const { authorizationUrl } = await authService.startOAuthLink(provider, redirectUri);
      window.location.assign(authorizationUrl);
    } catch (error) {
      setErrorMessage(extractApiError(error, `Could not connect ${PROVIDER_LABELS[provider]}.`));
      setLinkingProvider(null);
    }
  };

  const handleDisconnect = async (provider: OAuthProviderSlug) => {
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await unlinkMutation.mutateAsync(provider);
      setStatusMessage(`${PROVIDER_LABELS[provider]} disconnected.`);
    } catch (error) {
      setErrorMessage(extractApiError(error, `Could not disconnect ${PROVIDER_LABELS[provider]}.`));
    }
  };

  const handleSetPassword = async (event: React.FormEvent) => {
    event.preventDefault();
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await passwordMutation.mutateAsync({ password });
      setPassword('');
      setStatusMessage(res.message);
    } catch (error) {
      setErrorMessage(extractApiError(error, 'Could not set password.'));
    }
  };

  const canDisconnect = Boolean(data && (data.hasPassword || data.linkedProviders.length > 1));

  return (
    <Modal open={open} onClose={onClose} title='Connected accounts'>
      <div className='space-y-5'>
        {statusMessage && (
          <div
            role='status'
            className='rounded-lg border border-teal-200 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/60 px-3 py-2 text-xs text-teal-900 dark:text-teal-200'
          >
            {statusMessage}
          </div>
        )}

        {errorMessage && (
          <div
            role='alert'
            className='rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/60 px-3 py-2 text-xs text-red-900 dark:text-red-300'
          >
            {errorMessage}
          </div>
        )}

        {connectionsQuery.isLoading && (
          <p className='text-sm text-gray-600 dark:text-gray-400'>Loading connected accounts…</p>
        )}

        {data && (
          <>
            <div className='space-y-3'>
              {allProviders.map(provider => {
                const isLinked = linkedSet.has(provider);
                const isEnabled = data.enabledProviders.includes(provider);
                const label = PROVIDER_LABELS[provider];
                return (
                  <div
                    key={provider}
                    className='flex items-center justify-between gap-3 rounded-xl border border-gray-200 dark:border-gray-700 px-4 py-3'
                  >
                    <div className='flex items-center gap-3'>
                      <ProviderIcon provider={provider} />
                      <div>
                        <p className='text-sm font-medium text-gray-900 dark:text-gray-100'>{label}</p>
                        <p className='text-xs text-gray-600 dark:text-gray-400'>
                          {isLinked ? 'Connected' : isEnabled ? 'Not connected' : 'Not configured'}
                        </p>
                      </div>
                    </div>
                    {isLinked ? (
                      <Button
                        type='button'
                        variant='ghost'
                        disabled={!canDisconnect || unlinkMutation.isPending}
                        onClick={() => handleDisconnect(provider)}
                        aria-label={`Disconnect ${label}`}
                      >
                        Disconnect
                      </Button>
                    ) : (
                      <Button
                        type='button'
                        disabled={!isEnabled || linkingProvider === provider}
                        onClick={() => handleConnect(provider)}
                        aria-label={`Connect ${label}`}
                      >
                        Connect
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>

            {!data.hasPassword ? (
              <form onSubmit={handleSetPassword} className='space-y-3 border-t border-gray-200 dark:border-gray-700 pt-4'>
                <p className='text-xs text-gray-700 dark:text-gray-300'>
                  Set a password so you can sign in with email or disconnect your last social provider.
                </p>
                <Input
                  name='initialPassword'
                  type='password'
                  placeholder='New password (min 8 chars)'
                  value={password}
                  onChange={event => setPassword(event.target.value)}
                  minLength={8}
                  required
                />
                <Button
                  type='submit'
                  className='w-full'
                  isPending={passwordMutation.isPending}
                >
                  Set password
                </Button>
              </form>
            ) : (
              <p className='text-xs text-gray-600 dark:text-gray-400 border-t border-gray-200 dark:border-gray-700 pt-4'>
                Password sign-in is enabled for this account.
              </p>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
