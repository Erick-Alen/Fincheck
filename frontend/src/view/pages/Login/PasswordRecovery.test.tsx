import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError } from 'axios';
import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthProvider } from '@/app/context/AuthContext';
import { httpClient } from '@/app/services/httpClient';
import { clearAccessToken, getAccessToken, setAccessToken } from '@/app/services/tokenStore';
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
  options: {
    signedIn?: boolean;
    handleAuth?: (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>;
    onUsersMe?: (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>;
  } = {},
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  if (options.signedIn) {
    setAccessToken('fixture-token');
  } else {
    clearAccessToken();
  }

  const adapter: AxiosAdapter = async config => {
    if (config.url === '/auth/refresh') {
      return reply(config, { message: 'Invalid or expired refresh token.' }, 401);
    }
    if (config.url === '/auth/signout') {
      return reply(config, undefined, 204);
    }
    if (config.url === '/auth/providers' && !options.handleAuth) {
      return reply(config, { oauth: [], emailOtp: true });
    }
    if (config.url === '/users/me') {
      if (options.onUsersMe) {
        return options.onUsersMe(config);
      }
      return reply(config, { name: 'Erick', email: 'user@fincheck.local' });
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
    if (options.handleAuth && config.url?.startsWith('/auth/')) {
      return options.handleAuth(config);
    }
    throw new Error(`Unexpected request: ${config.method} ${config.url}`);
  };

  httpClient.defaults.adapter = adapter;
  window.history.replaceState(null, '', initialPath);

  render(
    <QueryClientProvider client={client}>
      <AuthProvider>
        <Router />
      </AuthProvider>
    </QueryClientProvider>,
  );

  return {
    user: userEvent.setup(),
    unmount() {
      cleanup();
      client.clear();
      httpClient.defaults.adapter = originalAdapter;
    },
  };
}

afterEach(() => {
  cleanup();
  clearAccessToken();
  localStorage.clear();
  httpClient.defaults.adapter = originalAdapter;
});

describe('Password recovery UI', () => {
  it('navigates from login to forgot-password', async () => {
    const { user } = mountAt('/login');
    await screen.findByRole('heading', { name: 'Sign in' }, { timeout: 3000 });

    const forgotLink = screen.getByRole('link', { name: 'Forgot password?' });
    expect(forgotLink).toHaveAttribute('href', '/forgot-password');

    await user.click(forgotLink);
    await screen.findByRole('heading', { name: 'Recover password' }, { timeout: 3000 });
    expect(window.location.pathname).toBe('/forgot-password');
  });

  it('completes the forgot-password and reset-password UI flow', async () => {
    const requests: Array<{ url?: string; body: unknown }> = [];
    const { user } = mountAt('/login', {
      async handleAuth(config) {
        if (config.url === '/auth/providers') {
          return reply(config, { oauth: [], emailOtp: true });
        }
        const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
        requests.push({ url: config.url, body });
        if (config.url === '/auth/forgot-password') {
          return reply(config, {
            message: 'If an account exists for that email, a 6-digit recovery code has been sent.',
          });
        }
        if (config.url === '/auth/reset-password') {
          return reply(config, {
            message: 'Password updated. You can now sign in.',
          });
        }
        throw new Error(`Unhandled auth URL: ${config.url}`);
      },
    });

    await screen.findByRole('heading', { name: 'Sign in' }, { timeout: 3000 });
    await user.click(screen.getByRole('link', { name: 'Forgot password?' }));
    await screen.findByRole('heading', { name: 'Recover password' }, { timeout: 3000 });

    await user.type(screen.getByLabelText('Email'), 'user@fincheck.local');
    await user.click(screen.getByRole('button', { name: 'Send recovery code' }));

    await screen.findByRole('heading', { name: 'Reset password' }, { timeout: 3000 });
    expect(window.location.pathname).toBe('/reset-password');
    expect(
      screen.getByText('If an account exists for that email, a 6-digit recovery code has been sent.'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Email')).toHaveValue('user@fincheck.local');

    await user.type(screen.getByLabelText('6-digit code'), '482910');
    await user.type(screen.getByLabelText('New password'), 'NewSecure@2026');
    await user.type(screen.getByLabelText('Confirm new password'), 'Mismatch@2026');
    await user.click(screen.getByRole('button', { name: 'Reset password' }));

    expect(await screen.findByText('Passwords do not match')).toBeInTheDocument();
    expect(requests).toHaveLength(1);

    await user.clear(screen.getByLabelText('Confirm new password'));
    await user.type(screen.getByLabelText('Confirm new password'), 'NewSecure@2026');
    await user.click(screen.getByRole('button', { name: 'Reset password' }));

    await screen.findByRole('heading', { name: 'Sign in' }, { timeout: 3000 });
    expect(window.location.pathname).toBe('/login');
    expect(screen.getByText('Password updated. You can now sign in.')).toBeInTheDocument();

    expect(requests).toEqual([
      { url: '/auth/forgot-password', body: { email: 'user@fincheck.local' } },
      {
        url: '/auth/reset-password',
        body: { email: 'user@fincheck.local', code: '482910', password: 'NewSecure@2026' },
      },
    ]);
  });

  it('redirects authenticated users and surfaces recovery errors', async () => {
    const first = mountAt('/forgot-password', { signedIn: true });
    await screen.findByRole('button', { name: 'Create a transaction or account' }, { timeout: 3000 });
    expect(window.location.pathname).toBe('/');
    first.unmount();

    const second = mountAt('/reset-password', { signedIn: true });
    await screen.findByRole('button', { name: 'Create a transaction or account' }, { timeout: 3000 });
    expect(window.location.pathname).toBe('/');
    second.unmount();

    let nextForgotStatus = 503;
    const third = mountAt('/forgot-password', {
      signedIn: false,
      async handleAuth(config) {
        if (config.url === '/auth/forgot-password') {
          return reply(
            config,
            {
              message:
                nextForgotStatus === 503
                  ? 'Could not send recovery code. Try again later.'
                  : 'Too many recovery attempts. Try again later.',
            },
            nextForgotStatus,
          );
        }
        throw new Error(`Unhandled URL: ${config.url}`);
      },
    });

    await screen.findByRole('heading', { name: 'Recover password' }, { timeout: 3000 });
    await third.user.type(screen.getByLabelText('Email'), 'user@fincheck.local');
    await third.user.click(screen.getByRole('button', { name: 'Send recovery code' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not send recovery code. Try again later.');

    nextForgotStatus = 429;
    await third.user.click(screen.getByRole('button', { name: 'Send recovery code' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many recovery attempts. Try again later.');
    third.unmount();

    let nextResetStatus = 400;
    const fourth = mountAt('/reset-password', {
      signedIn: false,
      async handleAuth(config) {
        if (config.url === '/auth/reset-password') {
          return reply(
            config,
            {
              message:
                nextResetStatus === 400
                  ? 'Invalid or expired recovery code.'
                  : 'Too many recovery attempts. Try again later.',
            },
            nextResetStatus,
          );
        }
        throw new Error(`Unhandled URL: ${config.url}`);
      },
    });

    await screen.findByRole('heading', { name: 'Reset password' }, { timeout: 3000 });
    await fourth.user.type(screen.getByLabelText('Email'), 'user@fincheck.local');
    await fourth.user.type(screen.getByLabelText('6-digit code'), '000000');
    await fourth.user.type(screen.getByLabelText('New password'), 'AnotherValid@123');
    await fourth.user.type(screen.getByLabelText('Confirm new password'), 'AnotherValid@123');
    await fourth.user.click(screen.getByRole('button', { name: 'Reset password' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid or expired recovery code.');

    nextResetStatus = 429;
    await fourth.user.click(screen.getByRole('button', { name: 'Reset password' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many recovery attempts. Try again later.');
    fourth.unmount();
  });

  it('signs out an open tab on focus when the backend revokes the session with 401', async () => {
    let revoked = false;
    const view = mountAt('/', {
      signedIn: true,
      onUsersMe: config =>
        revoked
          ? reply(config, { message: 'Invalid access token' }, 401)
          : reply(config, { name: 'Erick', email: 'user@fincheck.local' }),
    });

    await screen.findByRole('button', { name: 'Create a transaction or account' }, { timeout: 3000 });
    revoked = true;
    window.dispatchEvent(new Event('focus'));

    await screen.findByRole('heading', { name: 'Sign in' }, { timeout: 3000 });
    expect(getAccessToken()).toBeNull();
    expect(localStorage.getItem('accessToken')).toBeNull();
    view.unmount();
  });

  it('toggles password visibility independently on reset password fields', async () => {
    const view = mountAt('/reset-password', { signedIn: false });
    await screen.findByRole('heading', { name: 'Reset password' }, { timeout: 3000 });

    const newPasswordInput = screen.getByLabelText('New password');
    const confirmPasswordInput = screen.getByLabelText('Confirm new password');

    expect(newPasswordInput).toHaveAttribute('type', 'password');
    expect(confirmPasswordInput).toHaveAttribute('type', 'password');

    await view.user.click(screen.getByRole('button', { name: 'Show New password' }));
    expect(newPasswordInput).toHaveAttribute('type', 'text');
    expect(confirmPasswordInput).toHaveAttribute('type', 'password');

    await view.user.click(screen.getByRole('button', { name: 'Show Confirm new password' }));
    expect(confirmPasswordInput).toHaveAttribute('type', 'text');

    await view.user.click(screen.getByRole('button', { name: 'Hide New password' }));
    expect(newPasswordInput).toHaveAttribute('type', 'password');
    view.unmount();
  });
});
