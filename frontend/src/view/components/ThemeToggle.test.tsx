import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { storageKeys } from '@/app/config/storageKeys';
import { ThemeProvider } from '@/app/context/ThemeContext';
import { ThemeToggle } from './ThemeToggle';

describe('ThemeToggle', () => {
  let systemDark = false;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();

  beforeEach(() => {
    systemDark = false;
    listeners.clear();
    localStorage.removeItem(storageKeys.THEME);
    document.documentElement.classList.remove('dark');
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: query === '(prefers-color-scheme: dark)' ? systemDark : false,
        media: query,
        addEventListener: (_: string, cb: (event: MediaQueryListEvent) => void) => listeners.add(cb),
        removeEventListener: (_: string, cb: (event: MediaQueryListEvent) => void) => listeners.delete(cb),
      })),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('switches between light, dark, and system themes and persists preference', async () => {
    const user = userEvent.setup();
    render(
      <ThemeProvider>
        <ThemeToggle />
      </ThemeProvider>,
    );

    expect(document.documentElement).not.toHaveClass('dark');

    await user.click(screen.getByRole('button', { name: 'Theme' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Dark' }));
    expect(document.documentElement).toHaveClass('dark');
    expect(localStorage.getItem(storageKeys.THEME)).toBe('dark');

    await user.click(screen.getByRole('button', { name: 'Theme' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Light' }));
    expect(document.documentElement).not.toHaveClass('dark');
    expect(localStorage.getItem(storageKeys.THEME)).toBe('light');

    await user.click(screen.getByRole('button', { name: 'Theme' }));
    await user.click(await screen.findByRole('menuitem', { name: 'System' }));
    expect(localStorage.getItem(storageKeys.THEME)).toBe('system');
    expect(document.documentElement).not.toHaveClass('dark');

    systemDark = true;
    for (const listener of listeners) {
      listener({ matches: true } as MediaQueryListEvent);
    }
    await waitFor(() => expect(document.documentElement).toHaveClass('dark'));
  });
});
