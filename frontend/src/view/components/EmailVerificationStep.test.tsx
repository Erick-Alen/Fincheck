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

function mountAt(
  initialPath: string,
  handleAuth: (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clearAccessToken();
  localStorage.clear();
  sessionStorage.clear();

  const adapter: AxiosAdapter = async config => {
    if (config.url === '/auth/refresh') {
      return reply(config, { message: 'Invalid or expired refresh token.' }, 401);
    }
    if (config.url === '/users/me') {
      return reply(config, { name: 'Erick', email: 'erick@fincheck.local', role: 'USER' });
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

describe('EmailVerificationStep', () => {
  afterEach(() => {
    cleanup();
    clearAccessToken();
    localStorage.clear();
    sessionStorage.clear();
    httpClient.defaults.adapter = originalAdapter;
    vi.restoreAllMocks();
  });

  it('verifies email after signup and after an unverified signin without persisting the password', async () => {
    const secretPassword = 'SuperSecretPass@123';
    const registerRequests: Array<{ url?: string; body?: unknown }> = [];

    const registerView = mountAt('/register', async config => {
      const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
      registerRequests.push({ url: config.url, body });
      if (config.url === '/auth/signup') {
        return reply(config, { verificationRequired: true }, 201);
      }
      if (config.url === '/auth/otp/request') {
        return reply(config, { message: 'If an account exists for that email, a 6-digit sign-in code has been sent.' });
      }
      if (config.url === '/auth/verify-email') {
        return reply(config, { accessToken: 'verified-signup-jwt' });
      }
      throw new Error(`Unhandled URL: ${config.url}`);
    });

    await registerView.user.type(await screen.findByLabelText('Name'), 'Erick');
    await registerView.user.type(screen.getByLabelText('Email'), 'Erick@Fincheck.local');
    await registerView.user.type(screen.getByLabelText('Password'), secretPassword);
    await registerView.user.click(screen.getByRole('button', { name: 'Create account' }));

    expect(await screen.findByRole('heading', { name: 'Verify your email' })).toBeInTheDocument();

    await registerView.user.click(screen.getByRole('button', { name: 'Resend code' }));
    await waitFor(() =>
      expect(registerRequests).toContainEqual({
        url: '/auth/otp/request',
        body: { email: 'erick@fincheck.local' },
      }),
    );

    await registerView.user.type(screen.getByLabelText('6-digit verification code'), '123456');
    await registerView.user.click(screen.getByRole('button', { name: 'Verify email' }));

    await screen.findByRole('button', { name: 'Create a transaction or account' }, { timeout: 3000 });
    expect(getAccessToken()).toBe('verified-signup-jwt');
    expect(localStorage.getItem('accessToken')).toBeNull();
    expect(registerRequests).toContainEqual({
      url: '/auth/verify-email',
      body: { email: 'erick@fincheck.local', code: '123456', password: secretPassword },
    });

    // Ensure password was never persisted to storage or history state
    expect(JSON.stringify(localStorage)).not.toContain(secretPassword);
    expect(JSON.stringify(sessionStorage)).not.toContain(secretPassword);
    expect(JSON.stringify(window.history.state)).not.toContain(secretPassword);
    registerView.unmount();

    // Login path: signin rejects 403 EMAIL_NOT_VERIFIED -> requests OTP once and renders EmailVerificationStep
    const loginRequests: Array<{ url?: string; body?: unknown }> = [];
    const loginView = mountAt('/login', async config => {
      const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
      loginRequests.push({ url: config.url, body });
      if (config.url === '/auth/providers') {
        return reply(config, { oauth: [], emailOtp: true });
      }
      if (config.url === '/auth/signin') {
        return reply(
          config,
          { statusCode: 403, code: 'EMAIL_NOT_VERIFIED', message: 'Verify your email to continue.' },
          403,
        );
      }
      if (config.url === '/auth/otp/request') {
        return reply(config, { message: 'If an account exists for that email, a 6-digit sign-in code has been sent.' });
      }
      if (config.url === '/auth/verify-email') {
        return reply(config, { accessToken: 'verified-login-jwt' });
      }
      throw new Error(`Unhandled URL: ${config.url}`);
    });

    await screen.findByRole('heading', { name: 'Sign in' }, { timeout: 3000 });
    await loginView.user.type(screen.getByLabelText('Email'), 'Erick@Fincheck.local');
    await loginView.user.type(screen.getByLabelText('Password'), secretPassword);
    await loginView.user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('heading', { name: 'Verify your email' })).toBeInTheDocument();
    expect(loginRequests.filter(req => req.url === '/auth/otp/request')).toHaveLength(1);

    await loginView.user.type(screen.getByLabelText('6-digit verification code'), '654321');
    await loginView.user.click(screen.getByRole('button', { name: 'Verify email' }));

    await screen.findByRole('button', { name: 'Create a transaction or account' }, { timeout: 3000 });
    expect(getAccessToken()).toBe('verified-login-jwt');
    expect(localStorage.getItem('accessToken')).toBeNull();
    expect(loginRequests).toContainEqual({
      url: '/auth/verify-email',
      body: { email: 'erick@fincheck.local', code: '654321', password: secretPassword },
    });

    expect(JSON.stringify(localStorage)).not.toContain(secretPassword);
    expect(JSON.stringify(sessionStorage)).not.toContain(secretPassword);
    expect(JSON.stringify(window.history.state)).not.toContain(secretPassword);
    loginView.unmount();
  });
});
