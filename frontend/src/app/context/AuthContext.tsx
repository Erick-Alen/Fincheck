import {
  ReactNode,
  createContext,
  useCallback,
  useEffect,
  useState,
} from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { LaunchScreen } from '@/view/components/LaunchScreen';
import { QUERY_KEYS } from '../config/constants';
import { User } from '../entities/User';
import { authService } from '../services/authService';
import { refreshAccessToken, setUnauthorizedHandler } from '../services/httpClient';
import { clearAccessToken, getAccessToken, setAccessToken } from '../services/tokenStore';
import { usersService } from '../services/usersService';

const AUTH_CHANNEL_NAME = 'fincheck:auth';

type AuthContextValue = {
  signedIn: boolean;
  user: User | undefined;
  signIn: (accessToken: string) => void;
  signOut: () => Promise<void> | void;
};

export const AuthContext = createContext({} as AuthContextValue);

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const queryClient = useQueryClient();
  const [signedIn, setSignedIn] = useState<boolean>(() => getAccessToken() !== null);
  const [bootstrapping, setBootstrapping] = useState<boolean>(() => getAccessToken() === null);

  const clearLocalSession = useCallback(() => {
    clearAccessToken();
    queryClient.clear();
    setSignedIn(false);
  }, [queryClient]);

  const signIn = useCallback((accessToken: string) => {
    setAccessToken(accessToken);
    setSignedIn(true);
  }, []);

  const signOut = useCallback(async () => {
    clearAccessToken();
    await authService.signout().catch(() => {});
    queryClient.clear();
    setSignedIn(false);
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const channel = new BroadcastChannel(AUTH_CHANNEL_NAME);
        channel.postMessage({ type: 'signed_out' });
        channel.close();
      } catch {
        // Ignore BroadcastChannel errors in restricted browser environments.
      }
    }
  }, [queryClient]);

  useEffect(() => {
    try {
      localStorage.removeItem('accessToken');
    } catch {
      // Ignore storage access failures.
    }

    if (getAccessToken() !== null) {
      setBootstrapping(false);
      return;
    }

    let active = true;
    refreshAccessToken()
      .then(token => {
        if (!active) return;
        setAccessToken(token);
        setSignedIn(true);
      })
      .catch(() => {
        if (!active) return;
        clearAccessToken();
        setSignedIn(false);
      })
      .finally(() => {
        if (active) {
          setBootstrapping(false);
        }
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') {
      return;
    }
    let channel: BroadcastChannel;
    try {
      channel = new BroadcastChannel(AUTH_CHANNEL_NAME);
    } catch {
      return;
    }
    const handleMessage = (event: MessageEvent<{ type?: string }>) => {
      if (event.data?.type === 'signed_out') {
        clearLocalSession();
      }
    };
    channel.addEventListener('message', handleMessage);
    return () => {
      channel.removeEventListener('message', handleMessage);
      channel.close();
    };
  }, [clearLocalSession]);

  const { isError, isLoading, isSuccess, data, refetch } = useQuery({
    queryKey: QUERY_KEYS.USERS_ME,
    queryFn: () => usersService.me(),
    enabled: signedIn,
    staleTime: Infinity,
    retry: false,
  });

  useEffect(() => {
    setUnauthorizedHandler(() => {
      toast.error('Session expired!');
      clearLocalSession();
    });
    return () => setUnauthorizedHandler(undefined);
  }, [clearLocalSession]);

  useEffect(() => {
    if (!signedIn) return;
    const recheckSession = () => {
      if (document.visibilityState === 'hidden') return;
      void refetch();
    };
    window.addEventListener('focus', recheckSession);
    document.addEventListener('visibilitychange', recheckSession);
    return () => {
      window.removeEventListener('focus', recheckSession);
      document.removeEventListener('visibilitychange', recheckSession);
    };
  }, [signedIn, refetch]);

  useEffect(() => {
    if (isError) {
      toast.error('Session expired!');
      clearLocalSession();
    }
  }, [isError, clearLocalSession]);

  const showLaunchScreen = bootstrapping || (signedIn && isLoading);

  return (
    <AuthContext.Provider
      value={{
        signedIn: isSuccess && signedIn,
        user: data,
        signIn,
        signOut,
      }}
    >
      <LaunchScreen isLoading={showLaunchScreen} />
      {!showLaunchScreen && children}
    </AuthContext.Provider>
  );
};
