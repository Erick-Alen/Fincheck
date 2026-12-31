import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { AxiosError } from 'axios';
import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '@/app/context/AuthContext';
import { authService } from '@/app/services/authService';
import { httpClient } from '@/app/services/httpClient';
import { clearAccessToken } from '@/app/services/tokenStore';
import { Router } from '@/router';

function reply(config: InternalAxiosRequestConfig, data: unknown, status = 200): Promise<AxiosResponse> {
  const response: AxiosResponse = {
    data,
    status,
    statusText: status < 400 ? 'OK' : 'Error',
    headers: {},
    config,
  };
  if (status >= 400) {
    return Promise.reject(new AxiosError(`HTTP ${status}`, String(status), config, undefined, response));
  }
  return Promise.resolve(response);
}

const originalAdapter = httpClient.defaults.adapter;

describe('OAuthCallback and credentialed OAuth requests', () => {
  afterEach(() => {
    cleanup();
    clearAccessToken();
    httpClient.defaults.adapter = originalAdapter;
    vi.restoreAllMocks();
  });

  it('shows existing-account guidance and sends credentialed OAuth requests', async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    clearAccessToken();

    const adapter: AxiosAdapter = async config => {
      if (config.url === '/auth/refresh') {
        return reply(config, { message: 'Invalid or expired refresh token.' }, 401);
      }
      if (config.url === '/auth/oauth/microsoft/callback') {
        return reply(
          config,
          {
            statusCode: 409,
            code: 'OAUTH_ACCOUNT_EXISTS',
            message:
              'An account with this email already exists. Sign in with your password or an email code, then connect Microsoft from Connected accounts.',
          },
          409,
        );
      }
      throw new Error(`Unexpected request: ${config.method} ${config.url}`);
    };

    httpClient.defaults.adapter = adapter;
    window.history.replaceState(null, '', '/oauth/callback/microsoft?code=c&state=s');

    const rendered = render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <Router />
        </AuthProvider>
      </QueryClientProvider>,
    );

    const alert = await screen.findByRole('alert', {}, { timeout: 3000 });
    expect(alert).toHaveTextContent(/already exists/i);
    expect(alert).toHaveTextContent(/Connected accounts/i);

    const backLink = screen.getByRole('link', { name: 'Back to sign in' });
    expect(backLink).toHaveAttribute('href', '/login');
    rendered.unmount();

    // Service-level check: session & OAuth calls pass withCredentials: true; signup does not
    const observed: Array<{ url?: string; withCredentials?: boolean }> = [];
    httpClient.defaults.adapter = async config => {
      observed.push({ url: config.url, withCredentials: config.withCredentials });
      if (config.url?.endsWith('/start')) {
        return reply(config, { authorizationUrl: 'https://example.test/auth' });
      }
      if (config.url?.endsWith('/link/callback')) {
        return reply(config, { linked: true, provider: 'google' });
      }
      if (config.url === '/auth/signup') {
        return reply(config, { verificationRequired: true }, 201);
      }
      if (config.url === '/auth/signout') {
        return reply(config, undefined, 204);
      }
      return reply(config, { accessToken: 'tok' });
    };

    await authService.startOAuth('google', 'http://localhost:5173/oauth/callback/google');
    await authService.completeOAuth('google', {
      code: 'c',
      state: 's',
      redirectUri: 'http://localhost:5173/oauth/callback/google',
    });
    await authService.startOAuthLink('microsoft', 'http://localhost:5173/oauth/callback/microsoft/link');
    await authService.completeOAuthLink('microsoft', {
      code: 'c',
      state: 's',
      redirectUri: 'http://localhost:5173/oauth/callback/microsoft/link',
    });
    await authService.signin({ email: 'a@b.com', password: 'Password@123' });
    await authService.verifyEmail({ email: 'a@b.com', code: '123456', password: 'Password@123' });
    await authService.verifyEmailOtp({ email: 'a@b.com', code: '123456' });
    await authService.refresh();
    await authService.signout();
    await authService.signup({ name: 'A', email: 'a@b.com', password: 'Password@123' });

    expect(observed).toEqual([
      { url: '/auth/oauth/google/start', withCredentials: true },
      { url: '/auth/oauth/google/callback', withCredentials: true },
      { url: '/auth/oauth/microsoft/link/start', withCredentials: true },
      { url: '/auth/oauth/microsoft/link/callback', withCredentials: true },
      { url: '/auth/signin', withCredentials: true },
      { url: '/auth/verify-email', withCredentials: true },
      { url: '/auth/otp/verify', withCredentials: true },
      { url: '/auth/refresh', withCredentials: true },
      { url: '/auth/signout', withCredentials: true },
      { url: '/auth/signup', withCredentials: undefined },
    ]);
  });
});
