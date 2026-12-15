import {
  ReactNode,
  createContext,
  useCallback,
  useEffect,
  useState,
} from 'react';
import { storageKeys } from '../config/storageKeys';
import { setUnauthorizedHandler } from '../services/httpClient';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { usersService } from '../services/usersService';
import toast from 'react-hot-toast';
import { LaunchScreen } from '@/view/components/LaunchScreen';
import { User } from '../entities/User';
import { QUERY_KEYS } from '../config/constants';

type AuthContextValue = {
  signedIn: boolean;
  user: User | undefined
  signIn: (accessToken: string) => void;
  signOut: () => void;
};

export const AuthContext = createContext({} as AuthContextValue);

export const AuthProvider = ({ children }: { children: ReactNode }) => {

  const queryClient = useQueryClient()
  const [signedIn, setSignedIn] = useState<boolean>(() => {
    const storageAccessToken = localStorage.getItem(storageKeys.ACCESS_TOKEN);
    return !!storageAccessToken;
  });

  // const setAccessToken = useCallback((accessToken: string) => {
  //   httpClient.defaults.headers.common[
  //     'Authorization'
  //   ] = `Bearer ${accessToken}`;
  // }, []);

  // useEffect(() => {
  //   const storedAccessToken = localStorage.getItem(storageKeys.ACCESS_TOKEN);
  //   if (storedAccessToken) {
  //     setAccessToken(storageKeys.ACCESS_TOKEN);
  //   }
  // }, [setAccessToken]);

  const signIn = useCallback((accessToken: string) => {
    localStorage.setItem(storageKeys.ACCESS_TOKEN, accessToken);
    // setAccessToken(storageKeys.ACCESS_TOKEN);
    setSignedIn(true);
  }, []);

  const signOut = useCallback(() => {
    localStorage.removeItem(storageKeys.ACCESS_TOKEN);
    queryClient.clear();
    setSignedIn(false);
  }, [queryClient]);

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
      signOut();
    });
    return () => setUnauthorizedHandler(undefined);
  }, [signOut]);

  useEffect(() => {
    if (!signedIn) return;
    const recheckSession = () => {
      if (document.visibilityState === 'hidden') return;
      void refetch();
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key === storageKeys.ACCESS_TOKEN && !event.newValue) {
        signOut();
      }
    };
    window.addEventListener('focus', recheckSession);
    document.addEventListener('visibilitychange', recheckSession);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener('focus', recheckSession);
      document.removeEventListener('visibilitychange', recheckSession);
      window.removeEventListener('storage', handleStorage);
    };
  }, [signedIn, refetch, signOut]);

  useEffect(() => {
    if (isError) {
      toast.error('Session expired!');
      signOut();
    }
  }, [isError, signOut]);

  // return <LaunchScreen />;

  return (
    <AuthContext.Provider
      value={{
        signedIn: isSuccess && signedIn,
        user: data,
        signIn,
        signOut,
      }}
    >
      <LaunchScreen isLoading={isLoading} />
      {!isLoading && children}
    </AuthContext.Provider>
  );
};
