import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/app/context/AuthContext';
import { authService } from '@/app/services/authService';
import { usersService } from '@/app/services/usersService';
import OAuthCallback from '@/view/pages/OAuthCallback';
import { UserMenu } from './UserMenu';

describe('ConnectedAccountsModal and OAuth link callback', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('manages connected OAuth providers, initial password, and link callback', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let hasPassword = false;
    let linkedProviders: Array<{ provider: 'google' | 'microsoft'; createdAt: string }> = [
      { provider: 'google', createdAt: '2026-12-27T00:00:00.000Z' },
    ];

    const callOrder: string[] = [];
    const signInMock = vi.fn((token: string) => {
      callOrder.push(`signIn:${token}`);
    });

    const getConnectionsSpy = vi.spyOn(usersService, 'getConnections').mockImplementation(async () => {
      callOrder.push('getConnections');
      return {
        hasPassword,
        enabledProviders: ['google', 'microsoft'],
        linkedProviders: [...linkedProviders],
      };
    });

    const setPasswordSpy = vi.spyOn(usersService, 'setPassword').mockImplementation(async () => {
      hasPassword = true;
      return { message: 'Password created successfully.', accessToken: 'fresh-jwt-after-set-password' };
    });

    const unlinkSpy = vi.spyOn(usersService, 'unlinkConnection').mockImplementation(async provider => {
      linkedProviders = linkedProviders.filter(item => item.provider !== provider);
      return { unlinked: true, provider };
    });

    const startLinkSpy = vi
      .spyOn(authService, 'startOAuthLink')
      .mockResolvedValue({ authorizationUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?state=s1' });

    const originalLocation = window.location;
    const assignMock = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, origin: 'http://localhost:5173', assign: assignMock },
    });

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider
            value={{
              signedIn: true,
              user: { name: 'Erick', email: 'erick.alen@live.com' },
              signIn: signInMock,
              signOut: vi.fn(),
            }}
          >
            <UserMenu />
          </AuthContext.Provider>
        </QueryClientProvider>,
      );

      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: /account menu/i }));
      await user.click(await screen.findByText(/connected accounts/i));

      await waitFor(() => expect(getConnectionsSpy).toHaveBeenCalled());

      const disconnectGoogleBtn = await screen.findByRole('button', { name: /disconnect google/i });
      expect(disconnectGoogleBtn).toBeDisabled();

      fireEvent.change(screen.getByLabelText(/^new password/i), {
        target: { value: 'InitialPass@123' },
      });
      fireEvent.click(screen.getByRole('button', { name: /set password/i }));

      await waitFor(() =>
        expect(setPasswordSpy).toHaveBeenCalledWith({ password: 'InitialPass@123' }),
      );

      await waitFor(() =>
        expect(screen.getByRole('button', { name: /disconnect google/i })).not.toBeDisabled(),
      );
      expect(signInMock).toHaveBeenCalledWith('fresh-jwt-after-set-password');
      expect(callOrder.indexOf('signIn:fresh-jwt-after-set-password')).toBeLessThan(
        callOrder.lastIndexOf('getConnections'),
      );

      fireEvent.click(screen.getByRole('button', { name: /disconnect google/i }));
      await waitFor(() => expect(unlinkSpy).toHaveBeenCalledWith('google'));

      fireEvent.click(screen.getByRole('button', { name: /connect microsoft/i }));
      await waitFor(() =>
        expect(startLinkSpy).toHaveBeenCalledWith(
          'microsoft',
          'http://localhost:5173/oauth/callback/microsoft/link',
        ),
      );
      expect(assignMock).toHaveBeenCalledWith(
        'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?state=s1',
      );
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }

    const completeLinkSpy = vi
      .spyOn(authService, 'completeOAuthLink')
      .mockResolvedValue({ linked: true, provider: 'microsoft' });

    render(
      <AuthContext.Provider
        value={{
          signedIn: true,
          user: { name: 'Erick', email: 'erick.alen@live.com' },
          signIn: vi.fn(),
          signOut: vi.fn(),
        }}
      >
        <MemoryRouter initialEntries={['/oauth/callback/microsoft/link?code=c1&state=s1']}>
          <Routes>
            <Route path='/oauth/callback/:provider' element={<OAuthCallback />} />
            <Route path='/oauth/callback/:provider/link' element={<OAuthCallback />} />
            <Route path='/' element={<div>Dashboard Home</div>} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    await waitFor(() =>
      expect(completeLinkSpy).toHaveBeenCalledWith('microsoft', {
        code: 'c1',
        state: 's1',
        redirectUri: `${window.location.origin}/oauth/callback/microsoft/link`,
      }),
    );
    expect(await screen.findByText('Dashboard Home')).toBeInTheDocument();
  });
});
