import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/app/context/AuthContext';
import type { User } from '@/app/entities/User';
import { QUERY_KEYS } from '@/app/config/constants';
import { expenseChatService } from '@/app/services/expenseChatService';
import { DashboardContext } from '../DashboardContext';
import { ExpenseChat } from './index';

function renderCopilot(options?: {
  user?: User;
  valuesVisible?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const returnFocusRef = { current: document.createElement('button') };
  const user: User = options?.user ?? {
    name: 'Alice',
    email: 'alice@example.test',
    deletedAt: null,
    scheduledPurgeAt: null,
  };
  const onOpenChange = options?.onOpenChange ?? vi.fn();

  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AuthContext.Provider
          value={{
            signedIn: true,
            user,
            signIn: vi.fn(),
            signOut: vi.fn(),
          }}
        >
          <DashboardContext.Provider
            value={{
              valuesVisible: options?.valuesVisible ?? true,
              toggleValuesVisible: vi.fn(),
              setAmountsVisible: vi.fn(),
              isFiltersModalOpen: false,
              setIsFiltersModalOpen: vi.fn(),
              isNewAccountModalOpen: false,
              openNewAccountModal: vi.fn(),
              closeNewAccountModal: vi.fn(),
              isNewTransactionModalOpen: false,
              openNewTransactionModal: vi.fn(),
              closeNewTransactionModal: vi.fn(),
              newTransactionType: null,
              openEditAccountModal: vi.fn(),
              closeEditAccountModal: vi.fn(),
              isEditAccountModalOpen: false,
              accountBeingEdited: null,
            }}
          >
            <ExpenseChat
              open={options?.open ?? true}
              onOpenChange={onOpenChange}
              returnFocusRef={returnFocusRef}
            />
          </DashboardContext.Provider>
        </AuthContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  return { ...view, client, onOpenChange, returnFocusRef };
}

describe('Dashboard Copilot UI (S5)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('opens and resumes history (C32)', async () => {
    const user = userEvent.setup();

    vi.spyOn(expenseChatService, 'getInsights').mockResolvedValue({
      items: [
        {
          kind: 'budget',
          month: '2026-12',
          timeZone: 'UTC',
          categoryId: 'cat-1',
          categoryName: 'Food',
          spent: 90,
          monthlyLimit: 100,
          utilizationPercent: 90,
          status: 'warning',
        },
      ],
    });
    vi.spyOn(expenseChatService, 'listSessions').mockResolvedValue({
      items: [
        {
          id: 'sess-1',
          revision: 1,
          createdAt: '2026-12-03T10:00:00.000Z',
          updatedAt: '2026-12-03T10:05:00.000Z',
        },
      ],
      page: 1,
      pageSize: 20,
      total: 1,
    });
    vi.spyOn(expenseChatService, 'getSession').mockResolvedValue({
      id: 'sess-1',
      revision: 1,
      createdAt: '2026-12-03T10:00:00.000Z',
      updatedAt: '2026-12-03T10:05:00.000Z',
      page: 1,
      pageSize: 20,
      total: 1,
      turns: [
        {
          revision: 1,
          user: {
            version: 1,
            intentKind: 'create_expense',
            amountCents: 3000,
            localDate: '2026-12-03',
            status: 'ANSWERED',
            createdAt: '2026-12-03T10:01:00.000Z',
          },
          assistant: {
            version: 1,
            intentKind: 'create_expense',
            replyKind: 'proposal',
            action: 'CREATE_EXPENSE',
            amountCents: 3000,
            localDate: '2026-12-03',
            status: 'CONFIRMED',
            createdAt: '2026-12-03T10:01:01.000Z',
          },
        },
      ],
    });

    // Render with valuesVisible=false -> amounts masked!
    renderCopilot({ valuesVisible: false });
    const dialog = within(await screen.findByRole('dialog', { name: 'Fincheck chat' }));

    expect(await dialog.findByText(/Budget warning \(2026-12\):/)).toBeVisible();
    expect(dialog.getByText(/••••••/)).toBeVisible();
    expect(dialog.queryByText(/90,00/)).toBeNull();

    // Open History and resume session
    await user.click(dialog.getByRole('button', { name: 'History' }));
    await user.click(await dialog.findByText(/Conversation · 1 turn/));

    expect(await dialog.findByText(/Requested expense · •••••• · 2026-12-03/)).toBeVisible();
    expect(dialog.getByText(/Preview confirmed/)).toBeVisible();
    // No historical confirm button enabled
    expect(dialog.queryByRole('button', { name: 'Confirm' })).toBeNull();
  });

  it('stops live work (C33)', async () => {
    const user = userEvent.setup();

    vi.spyOn(expenseChatService, 'getInsights').mockResolvedValue({ items: [] });
    vi.spyOn(expenseChatService, 'listSessions').mockResolvedValue({
      items: [],
      page: 1,
      pageSize: 20,
      total: 0,
    });
    vi.spyOn(expenseChatService, 'createSession').mockResolvedValue({
      id: 'sess-stop',
      revision: 0,
      createdAt: '2026-12-03T10:00:00.000Z',
      updatedAt: '2026-12-03T10:00:00.000Z',
    });
    const getSessionSpy = vi.spyOn(expenseChatService, 'getSession').mockResolvedValue({
      id: 'sess-stop',
      revision: 0,
      createdAt: '2026-12-03T10:00:00.000Z',
      updatedAt: '2026-12-03T10:00:00.000Z',
      turns: [],
      page: 1,
      pageSize: 20,
      total: 0,
    });

    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(expenseChatService, 'prepareInSession').mockImplementation(
      async (_input, callbacks, signal) => {
        capturedSignal = signal;
        callbacks?.onDelta?.('Preparing…');
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      },
    );

    renderCopilot();
    const dialog = within(await screen.findByRole('dialog', { name: 'Fincheck chat' }));

    await user.type(dialog.getByLabelText('Describe your request'), 'Qual meu saldo?');
    await user.click(dialog.getByRole('button', { name: 'Send' }));

    expect(await dialog.findByText('Preparing…')).toBeVisible();
    await user.click(dialog.getByRole('button', { name: 'Stop' }));

    expect(capturedSignal?.aborted).toBe(true);
    await waitFor(() => {
      expect(getSessionSpy).toHaveBeenCalledWith('sess-stop', 1, 20);
    });
  });

  it('protects session changes (C34)', async () => {
    const user = userEvent.setup();

    vi.spyOn(expenseChatService, 'getInsights').mockResolvedValue({ items: [] });
    vi.spyOn(expenseChatService, 'listSessions').mockResolvedValue({
      items: [
        {
          id: 'sess-del',
          revision: 2,
          createdAt: '2026-12-03T10:00:00.000Z',
          updatedAt: '2026-12-03T10:05:00.000Z',
        },
      ],
      page: 1,
      pageSize: 20,
      total: 1,
    });
    const deleteSpy = vi.spyOn(expenseChatService, 'deleteSession').mockResolvedValue();

    // 1. Clear requires confirmation: Cancel sends zero DELETEs, Confirm sends one
    renderCopilot();
    const dialog = within(await screen.findByRole('dialog', { name: 'Fincheck chat' }));
    await user.click(dialog.getByRole('button', { name: 'History' }));
    await user.click(await dialog.findByRole('button', { name: 'Clear' }));
    expect(dialog.getByText('Clear conversation?')).toBeVisible();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(deleteSpy).not.toHaveBeenCalled();

    await user.click(dialog.getByRole('button', { name: 'Clear' }));
    await user.click(dialog.getByRole('button', { name: 'Confirm clear' }));
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith('sess-del');
    });

    // 2. Grace period: read-only mode hides composer, dictation, and clear controls
    cleanup();
    renderCopilot({
      user: {
        name: 'Grace User',
        email: 'grace@example.test',
        deletedAt: '2026-12-01T00:00:00.000Z',
        scheduledPurgeAt: '2026-12-31T00:00:00.000Z',
      },
    });
    const graceDialog = within(await screen.findByRole('dialog', { name: 'Fincheck chat' }));
    expect(graceDialog.getByText(/read-only mode/i)).toBeVisible();
    expect(graceDialog.queryByLabelText('Describe your request')).toBeNull();
    expect(graceDialog.queryByRole('button', { name: 'Start dictation' })).toBeNull();
    await user.click(graceDialog.getByRole('button', { name: 'History' }));
    expect(await graceDialog.findByText(/Conversation · 2 turns/)).toBeVisible();
    expect(graceDialog.queryByRole('button', { name: 'Clear' })).toBeNull();
  });

  it('keeps live reviews explicit (C35)', async () => {
    const user = userEvent.setup();

    vi.spyOn(expenseChatService, 'getInsights').mockResolvedValue({ items: [] });
    vi.spyOn(expenseChatService, 'listSessions').mockResolvedValue({
      items: [],
      page: 1,
      pageSize: 20,
      total: 0,
    });
    vi.spyOn(expenseChatService, 'createSession').mockResolvedValue({
      id: 'sess-live',
      revision: 0,
      createdAt: '2026-12-03T10:00:00.000Z',
      updatedAt: '2026-12-03T10:00:00.000Z',
    });

    const prepareSpy = vi.spyOn(expenseChatService, 'prepareInSession').mockResolvedValue({
      sessionId: 'sess-live',
      revision: 1,
      reply: {
        kind: 'proposal',
        action: 'CREATE_EXPENSE',
        proposalId: 'prop-1',
        preview: {
          name: 'Almoço',
          amountCents: 3000,
          date: '2026-12-03',
          account: 'Carteira',
          bankAccountId: 'acc-1',
          category: 'Food',
          categoryId: 'cat-1',
        },
      },
    });
    const confirmSpy = vi.spyOn(expenseChatService, 'confirm').mockResolvedValue();

    const { client } = renderCopilot();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const dialog = within(await screen.findByRole('dialog', { name: 'Fincheck chat' }));

    await user.type(dialog.getByLabelText('Describe your request'), 'Almoço de R$ 30');
    await user.click(dialog.getByRole('button', { name: 'Send' }));

    expect(await dialog.findByText('Almoço')).toBeVisible();
    expect(prepareSpy).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'sess-live', expectedRevision: 0 }),
      expect.any(Object),
      expect.any(AbortSignal),
    );
    expect(confirmSpy).not.toHaveBeenCalled();

    await user.click(dialog.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledWith('prop-1');
    });

    const invalidatedKeys = invalidateSpy.mock.calls.map(([arg]) => (arg as { queryKey?: unknown[] })?.queryKey);
    expect(invalidatedKeys).toContainEqual(QUERY_KEYS.TRANSACTIONS);
    expect(invalidatedKeys).toContainEqual(QUERY_KEYS.BANK_ACCOUNTS);
    expect(invalidatedKeys).toContainEqual(QUERY_KEYS.ANALYTICS);
    expect(invalidatedKeys).toContainEqual(QUERY_KEYS.COPILOT_INSIGHTS);
    expect(invalidatedKeys).toContainEqual(QUERY_KEYS.COPILOT_SESSIONS);
  });

  it('calls server session cancel on Cancel click and clears stale streamed insights on confirm (S5)', async () => {
    const user = userEvent.setup();

    const getInsightsSpy = vi.spyOn(expenseChatService, 'getInsights').mockResolvedValueOnce({
      items: [],
    });
    vi.spyOn(expenseChatService, 'listSessions').mockResolvedValue({
      items: [],
      page: 1,
      pageSize: 20,
      total: 0,
    });
    vi.spyOn(expenseChatService, 'createSession').mockResolvedValue({
      id: 'sess-s5',
      revision: 0,
      createdAt: '2026-12-03T10:00:00.000Z',
      updatedAt: '2026-12-03T10:00:00.000Z',
    });

    vi.spyOn(expenseChatService, 'prepareInSession').mockImplementationOnce(
      async (_input, callbacks) => {
        callbacks?.onInsight?.({
          kind: 'budget',
          month: '2026-12',
          timeZone: 'UTC',
          categoryId: 'cat-1',
          categoryName: 'Food',
          spent: 80,
          monthlyLimit: 100,
          utilizationPercent: 80,
          status: 'warning',
        });
        return {
          sessionId: 'sess-s5',
          revision: 1,
          reply: {
            kind: 'proposal',
            action: 'CREATE_EXPENSE',
            proposalId: 'prop-cancel',
            preview: {
              name: 'Café',
              amountCents: 1500,
              date: '2026-12-03',
              account: 'Carteira',
              bankAccountId: 'acc-1',
              category: 'Food',
              categoryId: 'cat-1',
            },
          },
        };
      },
    );

    const cancelSpy = vi
      .spyOn(expenseChatService, 'cancelSessionPreview')
      .mockResolvedValue({ sessionId: 'sess-s5', revision: 2 });

    renderCopilot();
    const dialog = within(await screen.findByRole('dialog', { name: 'Fincheck chat' }));

    await user.type(dialog.getByLabelText('Describe your request'), 'Café de R$ 15');
    await user.click(dialog.getByRole('button', { name: 'Send' }));

    expect(await dialog.findByText('Café')).toBeVisible();
    expect(dialog.getByText(/at 80%/)).toBeVisible();

    // 1. Cancel invokes server cancel endpoint with session id & revision
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(cancelSpy).toHaveBeenCalledWith('sess-s5', 1);
    });
    expect(await dialog.findByText('Expense canceled.')).toBeVisible();

    // 2. Confirm clears stale streamed insights so fresh Analytics data takes precedence
    vi.spyOn(expenseChatService, 'prepareInSession').mockImplementationOnce(
      async (_input, callbacks) => {
        callbacks?.onInsight?.({
          kind: 'budget',
          month: '2026-12',
          timeZone: 'UTC',
          categoryId: 'cat-1',
          categoryName: 'Food',
          spent: 80,
          monthlyLimit: 100,
          utilizationPercent: 80,
          status: 'warning',
        });
        return {
          sessionId: 'sess-s5',
          revision: 3,
          reply: {
            kind: 'proposal',
            action: 'CREATE_EXPENSE',
            proposalId: 'prop-confirm',
            preview: {
              name: 'Jantar',
              amountCents: 4000,
              date: '2026-12-03',
              account: 'Carteira',
              bankAccountId: 'acc-1',
              category: 'Food',
              categoryId: 'cat-1',
            },
          },
        };
      },
    );
    getInsightsSpy.mockResolvedValue({
      items: [
        {
          kind: 'budget',
          month: '2026-12',
          timeZone: 'UTC',
          categoryId: 'cat-1',
          categoryName: 'Food',
          spent: 120,
          monthlyLimit: 100,
          utilizationPercent: 120,
          status: 'exceeded',
        },
      ],
    });
    vi.spyOn(expenseChatService, 'confirm').mockResolvedValue();

    await user.type(dialog.getByLabelText('Describe your request'), 'Jantar de R$ 40');
    await user.click(dialog.getByRole('button', { name: 'Send' }));
    expect(await dialog.findByText('Jantar')).toBeVisible();
    await user.click(dialog.getByRole('button', { name: 'Confirm' }));

    expect(await dialog.findByText(/at 120%/)).toBeVisible();
    expect(dialog.queryByText(/at 80%/)).toBeNull();
  });
});
