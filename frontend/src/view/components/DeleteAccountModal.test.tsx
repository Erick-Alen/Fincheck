import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '@/app/context/AuthContext';
import { httpClient } from '@/app/services/httpClient';
import { clearAccessToken, getAccessToken, setAccessToken } from '@/app/services/tokenStore';
import { Router } from '@/router';

function reply(config: InternalAxiosRequestConfig, data: unknown, status = 200): Promise<AxiosResponse> {
  return Promise.resolve({
    data,
    status,
    statusText: 'OK',
    headers: {},
    config,
  });
}

const originalAdapter = httpClient.defaults.adapter;

describe('DeleteAccountModal', () => {
  afterEach(() => {
    cleanup();
    clearAccessToken();
    httpClient.defaults.adapter = originalAdapter;
    vi.restoreAllMocks();
  });

  it('exports data, confirms account deletion, and signs out', async () => {
    const createObjectURL = vi.fn(() => 'blob:fincheck-export');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeObjectURL });
    const requests: Array<{ url?: string; body?: unknown }> = [];

    setAccessToken('active-token');
    httpClient.defaults.adapter = (async config => {
      const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
      requests.push({ url: config.url, body });
      if (config.url === '/auth/signout') {
        return reply(config, undefined, 204);
      }
      if (config.url === '/users/me') {
        return reply(config, { name: 'Erick', email: 'user@fincheck.local', role: 'USER' });
      }
      if (config.url === '/bank-accounts' || config.url === '/transactions' || config.url === '/categories') {
        return reply(config, []);
      }
      if (config.url === '/auth/providers') {
        return reply(config, { oauth: [], emailOtp: true });
      }
      if (config.url === '/users/me/export') {
        return reply(config, { exportedAt: '2026-12-27T00:00:00.000Z', user: { email: 'user@fincheck.local' } });
      }
      if (config.url === '/users/me/delete/request') {
        return reply(config, { message: 'A 6-digit account deletion confirmation code has been sent to your email.' });
      }
      if (config.url === '/users/me/delete/confirm') {
        return reply(config, { message: 'Account scheduled for deletion.', scheduledPurgeAt: '2027-01-26T00:00:00.000Z' });
      }
      throw new Error(`Unexpected request: ${config.method} ${config.url}`);
    }) as AxiosAdapter;

    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    window.history.replaceState(null, '', '/');
    const view = render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <Router />
        </AuthProvider>
      </QueryClientProvider>,
    );
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Account menu' }, { timeout: 3000 }));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete account' }));

    await user.click(await screen.findByRole('button', { name: 'Export my data' }));
    expect(await screen.findByText('Data export downloaded.')).toBeInTheDocument();
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:fincheck-export');

    await user.click(screen.getByRole('button', { name: 'Send verification code' }));
    expect(
      await screen.findByText('A 6-digit account deletion confirmation code has been sent to your email.'),
    ).toBeInTheDocument();

    await user.type(screen.getByLabelText('6-digit code'), '987654');
    await user.type(screen.getByLabelText('Type DELETE to confirm'), 'DELETE');
    await user.click(screen.getByRole('button', { name: 'Delete my account' }));

    await screen.findByRole('heading', { name: 'Sign in' }, { timeout: 3000 });
    expect(getAccessToken()).toBeNull();
    expect(localStorage.getItem('accessToken')).toBeNull();
    expect(requests).toContainEqual({
      url: '/users/me/delete/confirm',
      body: { code: '987654', confirmation: 'DELETE' },
    });
    view.unmount();
  });
});
