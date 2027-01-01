import axios, { type InternalAxiosRequestConfig } from 'axios';
import {
  clearAccessToken,
  getAccessToken,
  getAuthEpoch,
  setAccessToken,
} from './tokenStore';

let unauthorizedHandler: (() => void) | undefined;
let inFlightRefresh: Promise<string> | null = null;

export function setUnauthorizedHandler(handler?: () => void) {
  unauthorizedHandler = handler;
}

export function notifyUnauthorized() {
  if (getAccessToken() !== null) {
    clearAccessToken();
    unauthorizedHandler?.();
  }
}

export const httpClient = axios.create({
  baseURL: import.meta.env.VITE_API_URL,
});

function isNonRefreshableAuthUrl(rawUrl?: string): boolean {
  if (!rawUrl) {
    return false;
  }
  const path = rawUrl.split('?')[0];
  if (path.includes('/auth/oauth/') && path.includes('/link/')) {
    return false;
  }
  return (
    path.endsWith('/auth/signin') ||
    path.endsWith('/auth/signup') ||
    path.endsWith('/auth/verify-email') ||
    path.endsWith('/auth/refresh') ||
    path.endsWith('/auth/signout') ||
    path.includes('/auth/otp/') ||
    path.includes('/auth/oauth/') ||
    path.endsWith('/auth/forgot-password') ||
    path.endsWith('/auth/reset-password') ||
    path.endsWith('/auth/reactivate')
  );
}

export function refreshAccessToken(): Promise<string> {
  if (inFlightRefresh) {
    return inFlightRefresh;
  }

  const epochAtStart = getAuthEpoch();

  inFlightRefresh = httpClient
    .post<{ accessToken: string }>('/auth/refresh', undefined, {
      withCredentials: true,
      headers: { 'X-Fincheck-CSRF': '1' },
    })
    .then(({ data }) => {
      if (getAuthEpoch() !== epochAtStart) {
        throw new Error('Session changed during refresh');
      }
      setAccessToken(data.accessToken);
      return data.accessToken;
    })
    .finally(() => {
      inFlightRefresh = null;
    });

  return inFlightRefresh;
}

httpClient.interceptors.request.use(async config => {
  const accessToken = getAccessToken();
  if (accessToken) {
    config.headers['Authorization'] = `Bearer ${accessToken}`;
  }
  return config;
});

httpClient.interceptors.response.use(
  async data => data,
  async error => {
    if (axios.isAxiosError(error) && error.response?.status === 401) {
      const config = error.config as (InternalAxiosRequestConfig & { _retry?: boolean }) | undefined;
      if (
        !config ||
        config._retry ||
        getAccessToken() === null ||
        isNonRefreshableAuthUrl(config.url)
      ) {
        return Promise.reject(error);
      }

      config._retry = true;
      const epochAt401 = getAuthEpoch();
      const authHeader = config.headers?.['Authorization'];
      const sentToken =
        typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
          ? authHeader.slice(7)
          : null;
      const currentToken = getAccessToken();

      let nextToken: string;
      if (currentToken && sentToken && currentToken !== sentToken) {
        nextToken = currentToken;
      } else {
        try {
          nextToken = await refreshAccessToken();
        } catch (refreshError) {
          if (getAuthEpoch() === epochAt401 && getAccessToken() !== null) {
            clearAccessToken();
            unauthorizedHandler?.();
          }
          return Promise.reject(refreshError);
        }
      }

      if (getAuthEpoch() !== epochAt401) {
        return Promise.reject(error);
      }

      config.headers = config.headers ?? new axios.AxiosHeaders();
      config.headers['Authorization'] = `Bearer ${nextToken}`;
      return httpClient(config);
    }
    return Promise.reject(error);
  },
);
