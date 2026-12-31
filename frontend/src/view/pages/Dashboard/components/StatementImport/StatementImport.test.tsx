import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AxiosError } from 'axios';
import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QUERY_KEYS } from '@/app/config/constants';
import { AuthContext } from '@/app/context/AuthContext';
import { httpClient } from '@/app/services/httpClient';
import { DashboardProvider } from '../DashboardContext';
import { StatementImportDialog } from './index';

function reply(config: InternalAxiosRequestConfig, data: unknown, status = 200): AxiosResponse {
  const response = { status, data, config, statusText: String(status), headers: {} };
  if (status >= 400) {
    throw new AxiosError(`HTTP ${status}`, 'ERR_BAD_RESPONSE', config, undefined, response);
  }
  return response;
}

const ACCOUNTS = [
  {
    id: 'acc-1',
    name: 'Checking',
    initialBalance: 1000,
    currentBalance: 1000,
    type: 'CHECKING',
    color: '#16836b',
  },
];

const CATEGORIES = [
  { id: 'cat-groc', name: 'Groceries', icon: 'grocery', type: 'OUTCOME' },
  { id: 'cat-food', name: 'Food', icon: 'food', type: 'OUTCOME' },
  { id: 'cat-sal', name: 'Salary', icon: 'salary', type: 'INCOME' },
];

const originalAdapter = httpClient.defaults.adapter;

afterEach(() => {
  cleanup();
  httpClient.defaults.adapter = originalAdapter;
  vi.useRealTimers();
});

function renderDialog(options: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  deletedAt?: string | null;
  queryClient?: QueryClient;
} = {}) {
  const queryClient =
    options.queryClient ??
    new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });
  const onOpenChange = options.onOpenChange ?? vi.fn();

  const authValue = {
    signedIn: true,
    user: {
      id: 'user-1',
      name: 'Tester',
      email: 'tester@example.com',
      role: 'USER' as const,
      deletedAt: options.deletedAt ?? null,
      scheduledPurgeAt: options.deletedAt ? '2027-01-30T00:00:00.000Z' : null,
      emailVerifiedAt: '2026-12-01T00:00:00.000Z',
    },
    signin: vi.fn(),
    signout: vi.fn(),
  };

  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <AuthContext.Provider value={authValue as never}>
        <DashboardProvider>
          <StatementImportDialog
            open={options.open ?? true}
            onOpenChange={onOpenChange}
          />
        </DashboardProvider>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );

  return { ...rendered, queryClient, onOpenChange };
}

describe('StatementImportDialog', () => {
  it('resumes and polls', async () => {
    let detailCalls = 0;
    let uploadedFormData: FormData | null = null;

    const adapter: AxiosAdapter = async config => {
      const url = config.url ?? '';
      const method = (config.method ?? 'get').toLowerCase();

      if (url === '/bank-accounts') {
        return reply(config, ACCOUNTS);
      }
      if (url === '/categories') {
        return reply(config, CATEGORIES);
      }
      if (url === '/imports/statements' && method === 'get') {
        return reply(config, {
          items: [
            {
              id: 'batch-hist-1',
              bankAccountId: 'acc-1',
              timeZone: 'America/Sao_Paulo',
              createdAt: '2026-12-01T10:00:00.000Z',
              status: 'FAILED',
              revision: 0,
              totalRows: 0,
              duplicateCount: 0,
              skippedCount: 0,
              unresolvedCount: 0,
              importedCount: 0,
              errorMessage: 'INVALID_STATEMENT',
            },
          ],
          page: 1,
          pageSize: 20,
          total: 1,
        });
      }
      if (url === '/imports/statements' && method === 'post') {
        uploadedFormData = config.data as FormData;
        return reply(config, { id: 'batch-new-1', status: 'PENDING' }, 202);
      }
      if (url === '/imports/statements/batch-new-1' && method === 'get') {
        detailCalls += 1;
        if (detailCalls === 1) {
          return reply(config, {
            id: 'batch-new-1',
            bankAccountId: 'acc-1',
            timeZone: 'America/Sao_Paulo',
            createdAt: '2026-12-01T12:00:00.000Z',
            status: 'PROCESSING',
            revision: 0,
            totalRows: 0,
            duplicateCount: 0,
            skippedCount: 0,
            unresolvedCount: 0,
            importedCount: 0,
            errorMessage: null,
            items: [],
            page: 1,
            pageSize: 50,
            total: 0,
          });
        }
        return reply(config, {
          id: 'batch-new-1',
          bankAccountId: 'acc-1',
          timeZone: 'America/Sao_Paulo',
          createdAt: '2026-12-01T12:00:00.000Z',
          status: 'READY_FOR_REVIEW',
          revision: 0,
          totalRows: 1,
          duplicateCount: 0,
          skippedCount: 0,
          unresolvedCount: 0,
          importedCount: 0,
          errorMessage: null,
          items: [
            {
              id: 'item-1',
              rowNumber: 1,
              day: '2026-12-01',
              signedAmountCents: -2500,
              name: 'Mercado',
              type: 'OUTCOME',
              categoryId: 'cat-groc',
              suggestionSource: 'keyword',
              duplicate: false,
              skip: false,
              transactionId: null,
            },
          ],
          page: 1,
          pageSize: 50,
          total: 1,
        });
      }
      if (url === '/imports/statements/batch-hist-1' && method === 'get') {
        return reply(config, {
          id: 'batch-hist-1',
          bankAccountId: 'acc-1',
          timeZone: 'America/Sao_Paulo',
          createdAt: '2026-12-01T10:00:00.000Z',
          status: 'FAILED',
          revision: 0,
          totalRows: 0,
          duplicateCount: 0,
          skippedCount: 0,
          unresolvedCount: 0,
          importedCount: 0,
          errorMessage: 'INVALID_STATEMENT',
          items: [],
          page: 1,
          pageSize: 50,
          total: 0,
        });
      }
      return reply(config, {}, 404);
    };
    httpClient.defaults.adapter = adapter;

    renderDialog();

    // Format guidance, deduplication note, and recent history visible
    expect(await screen.findByText(/Max 5 MiB/i)).toBeInTheDocument();
    expect(screen.getByText(/Deduplication note/i)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Open' })).toBeInTheDocument();

    // Open FAILED batch -> shows re-upload button
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(await screen.findByText(/INVALID_STATEMENT/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Upload another file' }));

    // Upload a CSV file and verify polling transitions PROCESSING -> READY_FOR_REVIEW
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fileInput = await screen.findByLabelText('Statement file');
    const file = new File(['date,description,amount\n2026-12-01,Mercado,-25.00\n'], 'stmt.csv', {
      type: 'text/csv',
    });
    fireEvent.change(fileInput, { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: /Upload statement/i }));

    await waitFor(() => {
      expect(uploadedFormData).not.toBeNull();
    });
    expect(uploadedFormData!.get('bankAccountId')).toBe('acc-1');
    expect(uploadedFormData!.get('timeZone')).toBeTruthy();

    expect(await screen.findByText(/Status: Processing/i)).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(2_100);
    });

    expect(await screen.findByText(/Status: Ready for review/i)).toBeInTheDocument();
    const callsAtReady = detailCalls;

    // No further polling once READY_FOR_REVIEW
    await act(async () => {
      vi.advanceTimersByTime(6_000);
    });
    expect(detailCalls).toBe(callsAtReady);
  });

  it('guards confirmation', async () => {
    let revision = 0;
    let commitCalls = 0;

    const adapter: AxiosAdapter = async config => {
      const url = config.url ?? '';
      const method = (config.method ?? 'get').toLowerCase();

      if (url === '/bank-accounts') return reply(config, ACCOUNTS);
      if (url === '/categories') return reply(config, CATEGORIES);
      if (url === '/imports/statements' && method === 'get') {
        return reply(config, {
          items: [
            {
              id: 'batch-rev',
              bankAccountId: 'acc-1',
              timeZone: 'America/Sao_Paulo',
              createdAt: '2026-12-01T12:00:00.000Z',
              status: 'READY_FOR_REVIEW',
              revision,
              totalRows: 2,
              duplicateCount: 1,
              skippedCount: 0,
              unresolvedCount: revision === 0 ? 1 : 0,
              importedCount: 0,
              errorMessage: null,
            },
          ],
          page: 1,
          pageSize: 20,
          total: 1,
        });
      }
      if (url === '/imports/statements/batch-rev' && method === 'get') {
        return reply(config, {
          id: 'batch-rev',
          bankAccountId: 'acc-1',
          timeZone: 'America/Sao_Paulo',
          createdAt: '2026-12-01T12:00:00.000Z',
          status: 'READY_FOR_REVIEW',
          revision,
          totalRows: 2,
          duplicateCount: 1,
          skippedCount: 0,
          unresolvedCount: revision === 0 ? 1 : 0,
          importedCount: 0,
          errorMessage: null,
          items: [
            {
              id: 'item-1',
              rowNumber: 1,
              day: '2026-12-01',
              signedAmountCents: -1500,
              name: 'Padaria',
              type: 'OUTCOME',
              categoryId: revision === 0 ? null : 'cat-food',
              suggestionSource: revision === 0 ? 'none' : 'manual',
              duplicate: false,
              skip: false,
              transactionId: null,
            },
            {
              id: 'item-2',
              rowNumber: 2,
              day: '2026-12-01',
              signedAmountCents: -1500,
              name: 'Padaria',
              type: 'OUTCOME',
              categoryId: null,
              suggestionSource: 'none',
              duplicate: true,
              skip: false,
              transactionId: null,
            },
          ],
          page: 1,
          pageSize: 50,
          total: 2,
        });
      }
      if (url === '/imports/statements/batch-rev/items/item-1' && method === 'patch') {
        revision = 1;
        return reply(config, {
          item: {
            id: 'item-1',
            rowNumber: 1,
            day: '2026-12-01',
            signedAmountCents: -1500,
            name: 'Padaria',
            type: 'OUTCOME',
            categoryId: 'cat-food',
            suggestionSource: 'manual',
            duplicate: false,
            skip: false,
            transactionId: null,
          },
          summary: {
            id: 'batch-rev',
            bankAccountId: 'acc-1',
            timeZone: 'America/Sao_Paulo',
            createdAt: '2026-12-01T12:00:00.000Z',
            status: 'READY_FOR_REVIEW',
            revision: 1,
            totalRows: 2,
            duplicateCount: 1,
            skippedCount: 0,
            unresolvedCount: 0,
            importedCount: 0,
            errorMessage: null,
          },
        });
      }
      if (url === '/imports/statements/batch-rev/commit' && method === 'post') {
        commitCalls += 1;
        revision = 2;
        return reply(
          config,
          { code: 'STALE_REVIEW', message: 'Stale revision' },
          409,
        );
      }
      return reply(config, {}, 404);
    };
    httpClient.defaults.adapter = adapter;

    renderDialog();
    fireEvent.click(await screen.findByRole('button', { name: 'Resume review' }));

    // Row 2 is duplicate -> inputs disabled
    expect(await screen.findByLabelText('Row 2 description')).toBeDisabled();
    expect(screen.getByText('Duplicate')).toBeInTheDocument();

    // Confirm & Import disabled while row 1 is unresolved
    const confirmBtn = screen.getByRole('button', { name: /Confirm & Import/i });
    expect(confirmBtn).toBeDisabled();

    // Assign category to row 1 -> Confirm & Import becomes enabled
    fireEvent.change(screen.getByLabelText('Row 1 category'), {
      target: { value: 'cat-food' },
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Confirm & Import/i })).not.toBeDisabled();
    });

    // Click Confirm -> 409 STALE_REVIEW reloads without auto-reposting
    fireEvent.click(screen.getByRole('button', { name: /Confirm & Import/i }));
    expect(await screen.findByText(/click Confirm & Import again/i)).toBeInTheDocument();
    expect(commitCalls).toBe(1);

    // Grace mode hides upload & confirm controls while keeping history reachable
    cleanup();
    renderDialog({ deletedAt: '2026-12-30T00:00:00.000Z' });
    expect(await screen.findByText(/Read-only mode/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Upload statement/i })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Resume review' }));
    expect(await screen.findByLabelText('Row 1 description')).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Confirm & Import/i })).not.toBeInTheDocument();
  });

  it('refreshes after success', async () => {
    let commitCalls = 0;
    let committed = false;
    let resolveCommit!: (value: AxiosResponse) => void;

    const adapter: AxiosAdapter = async config => {
      const url = config.url ?? '';
      const method = (config.method ?? 'get').toLowerCase();

      if (url === '/bank-accounts') return reply(config, ACCOUNTS);
      if (url === '/categories') return reply(config, CATEGORIES);
      if (url === '/imports/statements' && method === 'get') {
        return reply(config, {
          items: [
            {
              id: 'batch-ok',
              bankAccountId: 'acc-1',
              timeZone: 'America/Sao_Paulo',
              createdAt: '2026-12-01T12:00:00.000Z',
              status: 'READY_FOR_REVIEW',
              revision: 3,
              totalRows: 2,
              duplicateCount: 1,
              skippedCount: 0,
              unresolvedCount: 0,
              importedCount: 0,
              errorMessage: null,
            },
          ],
          page: 1,
          pageSize: 20,
          total: 1,
        });
      }
      if (url === '/imports/statements/batch-ok' && method === 'get') {
        return reply(config, {
          id: 'batch-ok',
          bankAccountId: 'acc-1',
          timeZone: 'America/Sao_Paulo',
          createdAt: '2026-12-01T12:00:00.000Z',
          status: committed ? 'COMMITTED' : 'READY_FOR_REVIEW',
          revision: 3,
          totalRows: 2,
          duplicateCount: 1,
          skippedCount: 0,
          unresolvedCount: 0,
          importedCount: committed ? 1 : 0,
          errorMessage: null,
          items: [
            {
              id: 'item-1',
              rowNumber: 1,
              day: '2026-12-01',
              signedAmountCents: -2500,
              name: 'Mercado',
              type: 'OUTCOME',
              categoryId: 'cat-groc',
              suggestionSource: 'keyword',
              duplicate: false,
              skip: false,
              transactionId: null,
            },
          ],
          page: 1,
          pageSize: 50,
          total: 1,
        });
      }
      if (url === '/imports/statements/batch-ok/commit' && method === 'post') {
        commitCalls += 1;
        return new Promise<AxiosResponse>(resolve => {
          resolveCommit = resolve;
        });
      }
      return reply(config, {}, 404);
    };
    httpClient.defaults.adapter = adapter;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    renderDialog({ queryClient });
    fireEvent.click(await screen.findByRole('button', { name: 'Resume review' }));

    const confirmBtn = await screen.findByRole('button', { name: /Confirm & Import/i });
    // Double-click sends only ONE commit request
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(commitCalls).toBe(1);
    });

    await act(async () => {
      committed = true;
      resolveCommit(
        reply({} as InternalAxiosRequestConfig, {
          id: 'batch-ok',
          bankAccountId: 'acc-1',
          timeZone: 'America/Sao_Paulo',
          createdAt: '2026-12-01T12:00:00.000Z',
          status: 'COMMITTED',
          revision: 3,
          totalRows: 2,
          duplicateCount: 1,
          skippedCount: 0,
          unresolvedCount: 0,
          importedCount: 1,
          errorMessage: null,
        }),
      );
    });

    expect(
      await screen.findByText(/Import complete: 1 imported · 1 duplicates · 0 skipped/i),
    ).toBeInTheDocument();

    const invalidatedKeys = invalidateSpy.mock.calls.map(c => c[0]?.queryKey);
    expect(invalidatedKeys).toContainEqual(QUERY_KEYS.BANK_ACCOUNTS);
    expect(invalidatedKeys).toContainEqual(QUERY_KEYS.TRANSACTIONS);
    expect(invalidatedKeys).toContainEqual(QUERY_KEYS.ANALYTICS);
    expect(invalidatedKeys).toContainEqual(QUERY_KEYS.STATEMENT_IMPORTS);
  });
});
