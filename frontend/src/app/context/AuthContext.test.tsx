import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError, AxiosHeaders, type AxiosAdapter, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import toast from 'react-hot-toast';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from './AuthContext';
import { useAuth } from '../hooks/useAuth';
import { httpClient } from '../services/httpClient';
import { clearAccessToken, getAccessToken } from '../services/tokenStore';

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

class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>();
  private listeners = new Set<(event: MessageEvent) => void>();

  constructor(public readonly name: string) {
    const group = FakeBroadcastChannel.channels.get(name) ?? new Set();
    group.add(this);
    FakeBroadcastChannel.channels.set(name, group);
  }

  addEventListener(_type: string, listener: (event: MessageEvent) => void) {
    this.listeners.add(listener);
  }

  removeEventListener(_type: string, listener: (event: MessageEvent) => void) {
    this.listeners.delete(listener);
  }

  postMessage(data: unknown) {
    const group = FakeBroadcastChannel.channels.get(this.name);
    if (!group) return;
    for (const peer of group) {
      if (peer === this) continue;
      for (const listener of peer.listeners) {
        listener({ data } as MessageEvent);
      }
    }
  }

  close() {
    FakeBroadcastChannel.channels.get(this.name)?.delete(this);
    this.listeners.clear();
  }
}

function StatusProbe({ label }: { label: string }) {
  const { signedIn, user, signOut } = useAuth();
  return (
    <div>
      <span data-testid={`status-${label}`}>{signedIn ? `signed-in:${user?.email}` : 'signed-out'}</span>
      <button type="button" onClick={() => void signOut()}>
        Sign out {label}
      </button>
    </div>
  );
}

const originalAdapter = httpClient.defaults.adapter;

describe('AuthProvider boot refresh, legacy scrub, signout & BroadcastChannel', () => {
  afterEach(() => {
    cleanup();
    clearAccessToken();
    localStorage.clear();
    httpClient.defaults.adapter = originalAdapter;
    FakeBroadcastChannel.channels.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('scrubs legacy localStorage.accessToken on mount, restores session on 200 refresh, and stays silent on 401', async () => {
    const toastErrorSpy = vi.spyOn(toast, 'error').mockImplementation(() => 'toast-id');
    localStorage.setItem('accessToken', 'legacy-stale-jwt');

    let refreshCalls = 0;
    httpClient.defaults.adapter = (async config => {
      if (config.url === '/auth/refresh') {
        refreshCalls += 1;
        return reply(config, { accessToken: 'boot-refreshed-jwt' });
      }
      if (config.url === '/users/me') {
        return reply(config, { name: 'Erick', email: 'erick@fincheck.local', role: 'USER' });
      }
      throw new Error(`Unexpected: ${config.url}`);
    }) as AxiosAdapter;

    const client1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view1 = render(
      <QueryClientProvider client={client1}>
        <AuthProvider>
          <StatusProbe label="ok" />
        </AuthProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId('status-ok')).toHaveTextContent('signed-in:erick@fincheck.local');
    expect(localStorage.getItem('accessToken')).toBeNull();
    expect(getAccessToken()).toBe('boot-refreshed-jwt');
    expect(refreshCalls).toBe(1);
    expect(toastErrorSpy).not.toHaveBeenCalled();
    view1.unmount();

    // Cold unauthenticated boot: 401 refresh renders signed-out with zero error toasts
    clearAccessToken();
    httpClient.defaults.adapter = (async config => {
      if (config.url === '/auth/refresh') {
        return reply(config, { message: 'Invalid or expired refresh token.' }, 401);
      }
      throw new Error(`Unexpected: ${config.url}`);
    }) as AxiosAdapter;

    const client2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view2 = render(
      <QueryClientProvider client={client2}>
        <AuthProvider>
          <StatusProbe label="cold" />
        </AuthProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId('status-cold')).toHaveTextContent('signed-out');
    expect(getAccessToken()).toBeNull();
    expect(toastErrorSpy).not.toHaveBeenCalled();
    view2.unmount();
  });

  it('calls POST /auth/signout with CSRF header and broadcasts signed_out to other tabs', async () => {
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);

    let signoutCalls = 0;
    httpClient.defaults.adapter = (async config => {
      if (config.url === '/auth/refresh') {
        return reply(config, { accessToken: 'tab-jwt' });
      }
      if (config.url === '/users/me') {
        return reply(config, { name: 'Erick', email: 'erick@fincheck.local', role: 'USER' });
      }
      if (config.url === '/auth/signout') {
        signoutCalls += 1;
        expect(config.withCredentials).toBe(true);
        const headers = AxiosHeaders.from(config.headers);
        expect(headers.get('X-Fincheck-CSRF')).toBe('1');
        return reply(config, undefined, 204);
      }
      throw new Error(`Unexpected: ${config.url}`);
    }) as AxiosAdapter;

    const clientA = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const clientB = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <>
        <QueryClientProvider client={clientA}>
          <AuthProvider>
            <StatusProbe label="tabA" />
          </AuthProvider>
        </QueryClientProvider>
        <QueryClientProvider client={clientB}>
          <AuthProvider>
            <StatusProbe label="tabB" />
          </AuthProvider>
        </QueryClientProvider>
      </>,
    );

    expect(await screen.findByTestId('status-tabA')).toHaveTextContent('signed-in:erick@fincheck.local');
    expect(await screen.findByTestId('status-tabB')).toHaveTextContent('signed-in:erick@fincheck.local');

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Sign out tabA' }));

    await waitFor(() => {
      expect(screen.getByTestId('status-tabA')).toHaveTextContent('signed-out');
      expect(screen.getByTestId('status-tabB')).toHaveTextContent('signed-out');
    });
    expect(signoutCalls).toBe(1);
    expect(getAccessToken()).toBeNull();
  });
});
