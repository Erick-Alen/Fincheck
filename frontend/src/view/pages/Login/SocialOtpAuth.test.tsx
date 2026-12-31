import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError } from 'axios';
import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '@/app/context/AuthContext';
import { httpClient } from '@/app/services/httpClient';
import { clearAccessToken, getAccessToken } from '@/app/services/tokenStore';
import { Router } from '@/router';

function reply(config: InternalAxiosRequestConfig, data: unknown, status = 200): Promise<AxiosResponse> {
  const response: AxiosResponse = {
    data,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: {},
    config,
  };
  if (status >= 400) {
    return Promise.reject(new AxiosError(`HTTP ${status}`, String(status), config, undefined, response));
  }
  return Promise.resolve(response);
}

const originalAdapter = httpClient.defaults.adapter;

function mountAt(
  initialPath: string,
  handleAuth: (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clearAccessToken();

  const adapter: AxiosAdapter = async config => {
    if (config.url === '/auth/refresh') {
      return reply(config, { message: 'Invalid or expired refresh token.' }, 401);
    }
    if (config.url === '/users/me') {
      return reply(config, { name: 'Erick', email: 'user@fincheck.local', role: 'USER' });
    }
    if (config.url === '/bank-accounts' && config.method === 'get') {
      return reply(config, []);
    }
    if (config.url === '/transactions' && config.method === 'get') {
      return reply(config, []);
    }
    if (config.url === '/categories') {
      return reply(config, []);
    }
    if (config.url?.startsWith('/auth/')) {
      return handleAuth(config);
    }
    throw new Error(`Unexpected request: ${config.method} ${config.url}`);
  };

  httpClient.defaults.adapter = adapter;
  window.history.replaceState(null, '', initialPath);
  const rendered = render(
    <QueryClientProvider client={client}>
      <AuthProvider>
        <Router />
      </AuthProvider>
    </QueryClientProvider>,
  );

  return {
    user: userEvent.setup(),
    unmount: rendered.unmount,
  };
}

describe('Social OAuth and Email OTP UI', () => {
  afterEach(() => {
    cleanup();
    clearAccessToken();
    httpClient.defaults.adapter = originalAdapter;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('initiates OAuth login and completes the OAuth callback flow', async () => {
    const requests: Array<{ url?: string; params?: unknown; body?: unknown }> = [];
    const loginView = mountAt('/login', async config => {
      requests.push({
        url: config.url,
        params: config.params,
        body: typeof config.data === 'string' ? JSON.parse(config.data) : config.data,
      });
      if (config.url === '/auth/providers') {
        return reply(config, { oauth: ['google', 'microsoft'], emailOtp: true });
      }
      if (config.url === '/auth/oauth/google/start') {
        return reply(config, { authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=signed-state' });
      }
      throw new Error(`Unhandled URL: ${config.url}`);
    });

    const googleButton = await screen.findByRole('button', { name: 'Continue with Google' }, { timeout: 3000 });
    expect(screen.getByRole('button', { name: 'Continue with Microsoft' })).toBeInTheDocument();

    await loginView.user.click(googleButton);
    await waitFor(() =>
      expect(requests.some(req => req.url === '/auth/oauth/google/start')).toBe(true),
    );
    loginView.unmount();

    const callbackView = mountAt('/oauth/callback/google?code=auth-code&state=signed-state', async config => {
      requests.push({
        url: config.url,
        body: typeof config.data === 'string' ? JSON.parse(config.data) : config.data,
      });
      if (config.url === '/auth/oauth/google/callback') {
        return reply(config, { accessToken: 'oauth-jwt-token' });
      }
      throw new Error(`Unhandled URL: ${config.url}`);
    });

    await screen.findByRole('button', { name: 'Create a transaction or account' }, { timeout: 3000 });
    expect(getAccessToken()).toBe('oauth-jwt-token');
    expect(localStorage.getItem('accessToken')).toBeNull();
    expect(requests).toContainEqual({
      url: '/auth/oauth/google/callback',
      body: {
        code: 'auth-code',
        state: 'signed-state',
        redirectUri: `${window.location.origin}/oauth/callback/google`,
      },
    });
    callbackView.unmount();
  });

  it('completes passwordless email OTP sign-in from the login page', async () => {
    const requests: Array<{ url?: string; body?: unknown }> = [];
    const view = mountAt('/login', async config => {
      const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
      requests.push({ url: config.url, body });
      if (config.url === '/auth/providers') {
        return reply(config, { oauth: [], emailOtp: true });
      }
      if (config.url === '/auth/otp/request') {
        return reply(config, { message: 'If an account exists for that email, a 6-digit sign-in code has been sent.' });
      }
      if (config.url === '/auth/otp/verify') {
        return reply(config, { accessToken: 'otp-jwt-token' });
      }
      throw new Error(`Unhandled URL: ${config.url}`);
    });

    await screen.findByRole('heading', { name: 'Sign in' }, { timeout: 3000 });
    await view.user.click(screen.getByRole('button', { name: 'Sign in with email code' }));

    await view.user.type(screen.getByLabelText('Email'), 'user@fincheck.local');
    await view.user.click(screen.getByRole('button', { name: 'Send sign-in code' }));

    expect(
      await screen.findByText('If an account exists for that email, a 6-digit sign-in code has been sent.'),
    ).toBeInTheDocument();

    await view.user.type(screen.getByLabelText('6-digit sign-in code'), '654321');
    await view.user.click(screen.getByRole('button', { name: 'Verify code' }));

    await screen.findByRole('button', { name: 'Create a transaction or account' }, { timeout: 3000 });
    expect(getAccessToken()).toBe('otp-jwt-token');
    expect(localStorage.getItem('accessToken')).toBeNull();
    expect(requests).toContainEqual({ url: '/auth/otp/request', body: { email: 'user@fincheck.local' } });
    expect(requests).toContainEqual({
      url: '/auth/otp/verify',
      body: { email: 'user@fincheck.local', code: '654321' },
    });
    view.unmount();
  });

  it('hides unconfigured social providers on login', async () => {
    const view = mountAt('/login', async config => {
      if (config.url === '/auth/providers') {
        return reply(config, { oauth: [], emailOtp: true });
      }
      throw new Error(`Unhandled URL: ${config.url}`);
    });

    await screen.findByRole('heading', { name: 'Sign in' }, { timeout: 3000 });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Sign in with email code' })).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: 'Continue with Google' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Continue with Microsoft' })).not.toBeInTheDocument();
    view.unmount();
  });
});
