import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError } from 'axios';
import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '@/app/context/AuthContext';
import { storageKeys } from '@/app/config/storageKeys';
import type { Transaction } from '@/app/entities/Transaction';
import { httpClient } from '@/app/services/httpClient';
import { clearAccessToken, getAccessToken, setAccessToken } from '@/app/services/tokenStore';
import { Router } from '@/router';

const account = {
  id: 'cash-account',
  name: 'Carteira',
  type: 'CASH',
  initialBalance: 100,
  currentBalance: 100,
  color: '#16836b',
};

const category = { id: 'food', name: 'Food', icon: 'food', type: 'OUTCOME' };
const expense: Transaction = {
  id: 'expense',
  name: 'Almoço',
  value: 45.9,
  type: 'OUTCOME',
  bankAccountId: account.id,
  categoryId: category.id,
  category,
  date: new Date().toISOString(),
};
const income: Transaction = {
  ...expense,
  id: 'income',
  name: 'Freelance',
  value: 50,
  type: 'INCOME',
  category: undefined,
};

const messagePath = '/transaction-chat/messages';
const transcriptionPath = '/transaction-chat/transcriptions';
const confirmPath = '/transaction-chat/proposals/expense-proposal/confirm';
const message = 'Gastei R$ 45,90 no almoço ontem';
const draft = { name: 'Almoço', amountCents: 4590, dateText: '2026-12-02' };

const clarification = {
  kind: 'clarification',
  field: 'accountName',
  message: 'Which account should I use?',
  options: [{ id: account.id, name: account.name }],
  draft,
};

const proposal = {
  kind: 'proposal',
  action: 'CREATE_EXPENSE',
  proposalId: 'expense-proposal',
  preview: {
    name: 'Almoço',
    amountCents: 4590,
    date: '2026-12-02',
    account: 'Carteira',
    bankAccountId: account.id,
    category: 'Food',
    categoryId: category.id,
  },
};

function reply(config: InternalAxiosRequestConfig, data: unknown, status = 200): AxiosResponse {
  const response = { status, data, config, statusText: String(status), headers: {} };
  if (status >= 400) {
    throw new AxiosError(`HTTP ${status}`, 'ERR_BAD_RESPONSE', config, undefined, response);
  }
  return response;
}

async function renderApp({
  signedIn = true,
  transactions = [],
  accounts = [account],
  categories = [category],
  handleChat,
}: {
  signedIn?: boolean;
  transactions?: Transaction[];
  accounts?: (typeof account)[];
  categories?: (typeof category)[];
  handleChat?: AxiosAdapter;
} = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const originalAdapter = httpClient.defaults.adapter;
  const adapter = vi.fn<AxiosAdapter>(async config => {
    if (config.url === '/users/me') {
      return reply(config, { name: 'Fincheck Test', email: 'fincheck@example.test' });
    }
    if (config.url === '/bank-accounts' && config.method === 'post') {
      const input = JSON.parse(config.data);
      const created = { id: 'new-wallet', currentBalance: input.initialBalance, ...input };
      accounts.push(created);
      return reply(config, created, 201);
    }
    if (config.url === '/bank-accounts') {
      const currentBalance = transactions.some(transaction => transaction.id === expense.id) ? 54.1 : 100;
      return reply(config, accounts.map(item => item.id === account.id ? { ...item, currentBalance } : item));
    }
    if (config.url === '/transactions' && config.method === 'get') {
      const type = config.params?.type;
      return reply(config, type ? transactions.filter(transaction => transaction.type === type) : transactions);
    }
    if (config.url === '/categories') {
      return reply(config, categories);
    }
    if (config.url === `/transactions/${expense.id}` && config.method === 'delete') {
      const index = transactions.findIndex(transaction => transaction.id === expense.id);
      if (index === -1) {
        return reply(config, {}, 404);
      }
      transactions.splice(index, 1);
      return reply(config, undefined, 204);
    }
    if (config.url === '/auth/refresh') {
      return reply(config, { message: 'Invalid or expired refresh token.' }, 401);
    }
    if (config.url === '/auth/signout') {
      return reply(config, undefined, 204);
    }
    if (config.url === '/auth/providers') {
      return reply(config, { oauth: [], emailOtp: true });
    }
    if (config.method === 'get' && config.url === '/transaction-chat/insights') {
      return reply(config, { items: [] });
    }
    if (config.method === 'get' && config.url === '/transaction-chat/sessions') {
      return reply(config, { items: [], page: 1, pageSize: 20, total: 0 });
    }
    if (config.method === 'get' && config.url?.startsWith('/transaction-chat/sessions/')) {
      return reply(config, {
        id: 'test-session-1',
        revision: sessionRevision,
        createdAt: '2026-12-01T12:00:00.000Z',
        updatedAt: '2026-12-01T12:00:00.000Z',
        turns: [],
        page: 1,
        pageSize: 20,
        total: 0,
      });
    }
    if (config.method === 'post' && config.url === '/transaction-chat/sessions') {
      sessionRevision = 0;
      return reply(
        config,
        {
          id: 'test-session-1',
          revision: 0,
          createdAt: '2026-12-01T12:00:00.000Z',
          updatedAt: '2026-12-01T12:00:00.000Z',
        },
        201,
      );
    }
    if (
      config.method === 'post' &&
      config.url?.startsWith('/transaction-chat/sessions/') &&
      config.url.endsWith('/cancel')
    ) {
      sessionRevision += 1;
      return reply(config, {
        sessionId: 'test-session-1',
        revision: sessionRevision,
      });
    }
    if (handleChat && config.method === 'post' && config.url?.startsWith('/transaction-chat/')) {
      return handleChat(config);
    }
    throw new Error(`Unconfigured API request: ${config.method} ${config.url}`);
  });
  let sessionRevision = 0;
  httpClient.defaults.adapter = adapter;

  const originalFetch = globalThis.fetch;
  if (handleChat) {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/transaction-chat/stream')) {
        const fakeConfig = {
          method: 'post',
          url: '/transaction-chat/messages',
          data: typeof init?.body === 'string' ? init.body : undefined,
          headers: init?.headers,
        } as unknown as InternalAxiosRequestConfig;
        try {
          const res = await handleChat(fakeConfig);
          sessionRevision += 1;
          const enc = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(enc.encode('event: delta\ndata: {"text":"Preparing…"}\n\n'));
              controller.enqueue(
                enc.encode(
                  `event: done\ndata: ${JSON.stringify({
                    sessionId: 'test-session-1',
                    revision: sessionRevision,
                    reply: res.data,
                  })}\n\n`,
                ),
              );
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
          });
        } catch (err: unknown) {
          const status = (err as { response?: { status?: number; data?: unknown } })?.response?.status ?? 500;
          const data = (err as { response?: { data?: unknown } })?.response?.data ?? {};
          return new Response(JSON.stringify(data), {
            status,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      return originalFetch(input, init);
    }) as typeof fetch;
  }

  if (signedIn) {
    setAccessToken('fixture-token');
  } else {
    clearAccessToken();
  }
  localStorage.setItem(storageKeys.VALUES_VISIBLE, 'true');
  window.history.replaceState(null, '', '/');
  render(
    <QueryClientProvider client={client}>
      <AuthProvider>
        <Router />
      </AuthProvider>
    </QueryClientProvider>,
  );

  restore = () => {
    cleanup();
    clearAccessToken();
    client.clear();
    httpClient.defaults.adapter = originalAdapter;
    globalThis.fetch = originalFetch;
  };
  // The router loads Dashboard and Login lazily on a cold start.
  if (signedIn) {
    await screen.findByRole('button', { name: 'Create a transaction or account' }, { timeout: 3000 });
  } else {
    await screen.findByRole('heading', { name: 'Sign in' }, { timeout: 3000 });
  }
  return { adapter, user: userEvent.setup() };
}

let restore: (() => void) | undefined;

function resetRenderedApp() {
  restore?.();
  restore = undefined;
}

afterEach(() => {
  resetRenderedApp();
});

async function openChat(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Create a transaction or account' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Fincheck chat' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Fincheck chat' }));
  return {
    dialog,
    composer: dialog.getByRole('textbox', { name: 'Describe your request' }),
    send: dialog.getByRole('button', { name: 'Send' }),
  };
}

describe('Fincheck chat', () => {
  it('shows dated results and uses existing dashboard and session controls', async () => {
    const handleChat = vi.fn<AxiosAdapter>()
      .mockImplementationOnce(async config => reply(config, {
        kind: 'result', message: '2026-11-01 to 2026-11-30 · Expenses R$ 45,90',
        rows: [{ label: 'Groceries', detail: '2026-11-15 · Carteira · R$ 45,90' }],
      }))
      .mockImplementationOnce(async config => reply(config, { kind: 'ui_action', action: 'hide_amounts', message: 'Hide amounts' }))
      .mockImplementationOnce(async config => reply(config, { kind: 'ui_action', action: 'open_filters', message: 'Open filters' }))
      .mockImplementationOnce(async config => reply(config, { kind: 'ui_action', action: 'register', message: 'Sign out and open registration' }));
    const { user } = await renderApp({ handleChat });
    async function sendChat(text: string, controls: Awaited<ReturnType<typeof openChat>>) {
      await user.type(controls.composer, text);
      await user.click(controls.send);
    }
    const initial = await openChat(user);
    await sendChat('How much did I spend in November?', initial);
    expect(await initial.dialog.findByText('Groceries')).toBeVisible();
    expect(initial.dialog.getByText(/2026-11-15/)).toBeVisible();
    await sendChat('Hide my balances', initial);
    await user.click(await initial.dialog.findByRole('button', { name: 'Hide amounts' }));
    expect(localStorage.getItem(storageKeys.VALUES_VISIBLE)).toBe('false');

    const filtering = await openChat(user);
    await sendChat('Open filters', filtering);
    await user.click(await filtering.dialog.findByRole('button', { name: 'Open filters' }));
    const filters = await screen.findByRole('dialog', { name: 'Filters' });
    await user.keyboard('{Escape}');
    await waitFor(() => expect(filters).not.toBeInTheDocument());

    const registration = await openChat(user);
    await sendChat('Register another account', registration);
    expect(getAccessToken()).toBe('fixture-token');
    await user.click(await registration.dialog.findByRole('button', { name: 'Sign out and open registration' }));
    await waitFor(() => expect(window.location.pathname).toBe('/register'));
    expect(getAccessToken()).toBeNull();
    expect(handleChat.mock.calls.every(([config]) => config.url === messagePath)).toBe(true);
  });

  it('displays the linked transaction count before deleting an account', async () => {
    const accounts = [account];
    const handleChat = vi.fn<AxiosAdapter>(async config => {
      if (config.url?.endsWith('/confirm')) {
        accounts.pop();
        return reply(config, { action: 'DELETE_ACCOUNT', bankAccountId: account.id });
      }
      return reply(config, {
        kind: 'action_proposal', action: 'DELETE_ACCOUNT', proposalId: 'account-proposal',
        message: 'Deleting this account will also delete its linked transactions.',
        fields: [{ label: 'Account', detail: 'Carteira' }, { label: 'Linked transactions', detail: '2' }],
      });
    });
    const { user } = await renderApp({ accounts, handleChat });
    const { dialog, composer, send } = await openChat(user);
    await user.type(composer, 'Delete the Carteira account');
    await user.click(send);
    const remove = await dialog.findByRole('button', { name: 'Delete account' });
    expect(dialog.getByText('Linked transactions')).toBeVisible();
    expect(dialog.getByText('2')).toBeVisible();
    expect(accounts).toHaveLength(1);
    await user.click(remove);
    expect(await dialog.findByText('Account deleted.')).toBeVisible();
    expect(handleChat.mock.calls.map(([config]) => config.url)).toEqual([messagePath, '/transaction-chat/proposals/account-proposal/confirm']);
  });

  it('displays readable account colors instead of raw hex codes in options and preview', async () => {
    const handleChat = vi.fn<AxiosAdapter>(async config => reply(config, {
      kind: 'action_options',
      message: 'Which account type should I use?',
      options: [
        {
          kind: 'action_proposal',
          action: 'CREATE_ACCOUNT',
          proposalId: 'acc-cash',
          message: 'Review the new account.',
          fields: [
            { label: 'Account', detail: 'PicPay' },
            { label: 'Type', detail: 'Cash' },
            { label: 'Opening balance', detail: 'R$ 16.000,00' },
            { label: 'Color', detail: '#00FF00' },
          ],
        },
      ],
    }));
    const { user } = await renderApp({ handleChat });
    const { dialog, composer, send } = await openChat(user);
    await user.type(composer, 'Crie uma conta PicPay com valor inicial de 16 mil reais na cor verde');
    await user.click(send);

    const optionBtn = await dialog.findByRole('button', { name: /PicPay.*Cash.*Green/ });
    expect(optionBtn).toBeVisible();
    expect(dialog.queryByText(/#00FF00/i)).not.toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Cancel' })).toBeEnabled();

    await user.click(optionBtn);
    expect(await dialog.findByRole('button', { name: 'Create account' })).toBeEnabled();
    expect(dialog.getByText('PicPay · Cash · R$ 16.000,00 · Green')).toBeVisible();
    expect(dialog.getByText('Green')).toBeVisible();
    expect(dialog.queryByText(/#00FF00/i)).not.toBeInTheDocument();
  });

  it('requires selection and confirmation to delete an expense and refresh its balance', async () => {
    const transactions = [expense];
    const deleteProposal = { ...proposal, action: 'DELETE_EXPENSE', proposalId: 'delete-preview' };
    const options = [
      { ...proposal.preview, id: expense.id },
      { ...proposal.preview, id: 'another-expense', account: 'Main account' },
    ];
    const deleteConfirmPath = '/transaction-chat/proposals/delete-preview/confirm';
    const handleChat = vi.fn<AxiosAdapter>(async config => {
      if (config.url === deleteConfirmPath) {
        transactions.pop();
        return reply(config, { action: 'DELETE_EXPENSE', transactionId: expense.id });
      }
      if (JSON.parse(config.data).deleteExpenseId === expense.id) {
        return reply(config, deleteProposal);
      }
      return reply(config, { kind: 'expense_selection', message: 'Which expense should I delete?', options });
    });
    const { user } = await renderApp({ transactions, handleChat });
    await screen.findByRole('button', { name: /Almoço/ });
    await waitFor(() => expect(screen.getAllByText(/^R\$\s*54,10$/)).toHaveLength(2));
    const { dialog, composer, send } = await openChat(user);
    const request = 'Delete yesterday’s lunch expense';

    await user.type(composer, request);
    await user.click(send);
    expect(dialog.queryByRole('button', { name: 'Delete expense' })).not.toBeInTheDocument();
    await user.click(await dialog.findByRole('button', { name: /Almoço.*Carteira/ }));
    await dialog.findByRole('button', { name: 'Delete expense' });
    expect(dialog.queryByRole('button', { name: 'Edit details' })).not.toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(dialog.getByText('Deletion canceled.')).toBeVisible();
    expect(handleChat.mock.calls.map(([config]) => config.url)).toEqual([messagePath, messagePath]);

    await user.type(dialog.getByRole('textbox', { name: 'Describe your request' }), request);
    await user.click(dialog.getByRole('button', { name: 'Send' }));
    await user.click(await dialog.findByRole('button', { name: /Almoço.*Carteira/ }));
    await user.click(await dialog.findByRole('button', { name: 'Delete expense' }));
    expect(await dialog.findByText('Expense deleted.')).toBeVisible();
    expect(handleChat.mock.calls.at(-1)?.[0].url).toBe(deleteConfirmPath);
    await user.click(dialog.getByRole('button', { name: 'Close chat' }));
    expect(await screen.findByText('No transactions found')).toBeVisible();
    await waitFor(() => expect(screen.getAllByText(/^R\$\s*100,00$/)).toHaveLength(2));
  });

  it('creates the first account inside the chat and resumes the original expense', async () => {
    const route = vi.fn<AxiosAdapter>()
      .mockImplementationOnce(async config => reply(config, {
        ...clarification, message: 'Create an account to continue with this expense.',
        options: [], action: 'create_account',
      }))
      .mockImplementationOnce(async config => reply(config, {
        ...proposal, preview: { ...proposal.preview, account: 'Wallet' },
      }));
    const { user, adapter } = await renderApp({ accounts: [], handleChat: route });
    const { dialog, composer, send } = await openChat(user);
    await user.type(composer, message);
    await user.click(send);
    expect(await dialog.findByText('Create an account to continue with this expense.')).toBeVisible();

    await user.click(dialog.getByRole('button', { name: 'Create an account' }));
    await user.click(dialog.getByRole('button', { name: 'Back to chat' }));
    expect(dialog.getByText(message)).toBeVisible();
    await user.click(dialog.getByRole('button', { name: 'Create an account' }));
    await user.type(dialog.getByRole('textbox', { name: 'Account name' }), 'Wallet');
    await user.click(dialog.getByRole('button', { name: 'Create account' }));

    expect(await dialog.findByRole('button', { name: 'Confirm' })).toBeVisible();
    expect(dialog.getAllByText('Wallet')).toHaveLength(2);
    expect(dialog.getByText(/^R\$\s*45,90$/)).toBeVisible();
    expect(route).toHaveBeenCalledTimes(2);
    expect(JSON.parse(route.mock.calls[1][0].data)).toMatchObject({ draft: { ...draft, bankAccountId: 'new-wallet' } });
    expect(JSON.parse(route.mock.calls[1][0].data)).not.toHaveProperty('message');
    expect(adapter.mock.calls.filter(([config]) => config.url === '/bank-accounts' && config.method === 'post')).toHaveLength(1);
  });

  it('clarifies the account and updates the displayed balance and transactions after confirmation', async () => {
    const transactions: Transaction[] = [];
    const handleChat = vi.fn<AxiosAdapter>(async config => {
      if (config.url === messagePath) {
        const request = JSON.parse(config.data);
        if (request.message === message) {
          return reply(config, clarification);
        }
        expect(request.draft).toMatchObject({ ...draft, bankAccountId: account.id });
        return reply(config, proposal);
      }
      expect(config.url).toBe(confirmPath);
      transactions.push(expense);
      return reply(config, { action: 'CREATE_EXPENSE', transactionId: expense.id });
    });
    const { user } = await renderApp({ transactions, handleChat });

    await screen.findByText('No transactions found');
    await waitFor(() => expect(screen.getAllByText(/^R\$\s*100,00$/)).toHaveLength(2));
    const { dialog, composer, send } = await openChat(user);
    expect(composer).toHaveValue('');
    expect(send).toBeDisabled();
    await user.type(composer, message);
    await user.click(send);

    expect(await dialog.findByText(clarification.message)).toBeVisible();
    expect(dialog.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: account.name }));
    const confirm = await dialog.findByRole('button', { name: 'Confirm' });
    for (const value of ['Almoço', /^R\$\s*45,90$/, 'Dec 2, 2026', 'Food']) {
      expect(dialog.getByText(value, { exact: true })).toBeVisible();
    }
    expect(handleChat.mock.calls.map(([request]) => request.url)).toEqual([messagePath, messagePath]);

    await user.click(confirm);
    expect(await dialog.findByText('Expense recorded.')).toBeVisible();
    await user.click(dialog.getByRole('button', { name: 'Close chat' }));

    expect(await screen.findByRole('button', { name: /Almoço/ })).toBeVisible();
    await waitFor(() => expect(screen.getAllByText(/^R\$\s*54,10$/)).toHaveLength(2));
    expect(screen.getByRole('button', { name: 'Create a transaction or account' })).toHaveFocus();
    expect(handleChat.mock.calls.map(([request]) => request.url)).toEqual([messagePath, messagePath, confirmPath]);
  });

  it('preserves an incomplete expense when closing and reopening chat', async () => {
    const handleChat = vi.fn<AxiosAdapter>(async config => reply(config, {
      kind: 'clarification', field: 'amountCents', message: 'How much did you spend in BRL?',
      draft: { name: 'Almoço', dateText: '2026-12-05' },
    }));
    const { user } = await renderApp({ handleChat });
    const controls = await openChat(user);
    await user.type(controls.composer, 'Paguei o almoço');
    await user.click(controls.send);
    await controls.dialog.findByText('How much did you spend in BRL?');
    await user.click(controls.dialog.getByRole('button', { name: 'Close chat' }));
    const reopened = await openChat(user);
    expect(reopened.dialog.getByText('How much did you spend in BRL?')).toBeVisible();
    await user.type(reopened.composer, 'R$ 50');
    await user.click(reopened.send);
    await waitFor(() => expect(handleChat).toHaveBeenCalledTimes(2));
    expect(JSON.parse(handleChat.mock.calls[1][0].data).draft).toEqual({ name: 'Almoço', dateText: '2026-12-05' });
  });

  it('accepts a natural-language correction of a pending expense before confirmation', async () => {
    const updated = { ...proposal, proposalId: 'corrected', preview: { ...proposal.preview, amountCents: 5000 } };
    const handleChat = vi.fn<AxiosAdapter>()
      .mockImplementationOnce(async config => reply(config, proposal))
      .mockImplementationOnce(async config => reply(config, updated));
    const { user } = await renderApp({ handleChat });
    const controls = await openChat(user);
    await user.type(controls.composer, message);
    await user.click(controls.send);
    await controls.dialog.findByRole('button', { name: 'Confirm' });
    const correction = controls.dialog.getByRole('textbox', { name: 'Describe your request' });
    await user.type(correction, 'Na verdade foram R$ 50');
    await user.click(controls.dialog.getByRole('button', { name: 'Send' }));
    expect(await controls.dialog.findByText(/^R\$\s*50,00$/)).toBeVisible();
    expect(JSON.parse(handleChat.mock.calls[1][0].data).draft).toMatchObject({ name: 'Almoço', amountCents: 4590 });
    expect(handleChat.mock.calls.every(([config]) => config.url === messagePath)).toBe(true);
  });

  it('cancels a preview without committing and starts the next request without the previous draft', async () => {
    const handleChat = vi.fn<AxiosAdapter>(async config => reply(config, proposal));
    const { user } = await renderApp({ handleChat });
    const { dialog, composer, send } = await openChat(user);
    await user.type(composer, message);
    await user.click(send);
    await user.click(await dialog.findByRole('button', { name: 'Cancel' }));

    const newComposer = dialog.getByRole('textbox', { name: 'Describe your request' });
    expect(newComposer).toHaveValue('');
    expect(dialog.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument();
    await user.type(newComposer, 'Paguei a internet');
    await user.click(dialog.getByRole('button', { name: 'Send' }));
    await dialog.findByRole('button', { name: 'Confirm' });
    expect(handleChat.mock.calls.map(([request]) => request.url)).toEqual([messagePath, messagePath]);
    expect(JSON.parse(handleChat.mock.calls[1][0].data)).not.toHaveProperty('draft');
  });

  it('lets the user edit the expense and requires confirmation of the updated preview', async () => {
    const wallet = { ...account, id: 'wallet', name: 'Wallet' };
    const travel = { ...category, id: 'travel', name: 'Travel' };
    const updated = {
      ...proposal,
      proposalId: 'updated-proposal',
      preview: {
        name: 'Train ticket', amountCents: 5025, date: '2026-12-03',
        account: wallet.name, bankAccountId: wallet.id, category: travel.name, categoryId: travel.id,
      },
    };
    const handleChat = vi.fn<AxiosAdapter>()
      .mockImplementationOnce(async config => reply(config, proposal))
      .mockImplementationOnce(async config => reply(config, {}, 503))
      .mockImplementationOnce(async config => reply(config, updated))
      .mockImplementationOnce(async config => reply(config, {}));
    const { user } = await renderApp({ accounts: [account, wallet], categories: [category, travel], handleChat });
    const { dialog, composer } = await openChat(user);
    await user.type(composer, message);
    await user.click(dialog.getByRole('button', { name: 'Send' }));
    await user.click(await dialog.findByRole('button', { name: 'Edit details' }));
    const description = dialog.getByRole('textbox', { name: 'Description' });
    expect(description).toHaveValue('Almoço');
    expect(dialog.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument();
    await user.clear(description);
    await user.type(description, 'Discard this edit');
    await user.click(dialog.getByRole('button', { name: 'Back to preview' }));
    expect(dialog.getByText('Almoço')).toBeVisible();
    expect(handleChat).toHaveBeenCalledTimes(1);

    await user.click(dialog.getByRole('button', { name: 'Edit details' }));
    const name = dialog.getByRole('textbox', { name: 'Description' });
    const amount = dialog.getByRole('textbox', { name: 'Amount (BRL)' });
    await user.clear(name);
    await user.type(name, 'Train ticket');
    await user.clear(amount);
    await user.type(amount, '50,25');
    fireEvent.change(dialog.getByLabelText('Date'), { target: { value: '2026-12-03' } });
    await user.selectOptions(dialog.getByRole('combobox', { name: 'Account' }), wallet.id);
    await user.selectOptions(dialog.getByRole('combobox', { name: 'Category' }), travel.id);
    await user.click(dialog.getByRole('button', { name: 'Review changes' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('Could not prepare the expense');
    expect(name).toHaveValue('Train ticket');
    await user.click(dialog.getByRole('button', { name: 'Review changes' }));

    expect(await dialog.findByText('Train ticket')).toBeVisible();
    expect(dialog.getByText('Wallet')).toBeVisible();
    expect(dialog.getByText('Travel')).toBeVisible();
    expect(JSON.parse(handleChat.mock.calls[2][0].data)).toEqual({
      sessionId: 'test-session-1',
      expectedRevision: 1,
      timeZone: expect.any(String),
      draft: { name: 'Train ticket', amountCents: 5025, dateText: '2026-12-03', bankAccountId: wallet.id, categoryId: travel.id },
    });
    expect(handleChat.mock.calls.map(([request]) => request.url)).toEqual([messagePath, messagePath, messagePath]);
    await user.click(dialog.getByRole('button', { name: 'Confirm' }));
    expect(await dialog.findByText('Expense recorded.')).toBeVisible();
    expect(handleChat.mock.calls[3][0].url).toBe('/transaction-chat/proposals/updated-proposal/confirm');
  });

  it('disables confirmation while pending and retries the same proposal after a lost response', async () => {
    let respondToConfirmation: (() => void) | undefined;
    const handleChat = vi.fn<AxiosAdapter>(async config => {
      if (config.url === messagePath) {
        return reply(config, proposal);
      }
      if (!respondToConfirmation) {
        return new Promise((_, reject) => {
          respondToConfirmation = () => reject(new AxiosError('Network Error', 'ERR_NETWORK'));
        });
      }
      return reply(config, { action: 'CREATE_EXPENSE', transactionId: expense.id });
    });
    const { user } = await renderApp({ handleChat });
    const { dialog, composer, send } = await openChat(user);
    await user.type(composer, message);
    await user.click(send);
    const confirm = await dialog.findByRole('button', { name: 'Confirm' });
    await user.click(confirm);

    expect(dialog.getByRole('status')).toHaveTextContent('Confirming change');
    expect(confirm).toBeDisabled();
    expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    respondToConfirmation?.();

    expect(await dialog.findByRole('alert')).toHaveTextContent('Try confirming again');
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    expect(await dialog.findByText('Expense recorded.')).toBeVisible();
    expect(handleChat.mock.calls.map(([request]) => request.url)).toEqual([messagePath, confirmPath, confirmPath]);
  });

  it('dismisses a stale preview and asks for a fresh request after a conflict', async () => {
    const handleChat = vi.fn<AxiosAdapter>()
      .mockImplementationOnce(async config => reply(config, proposal))
      .mockImplementationOnce(async config => reply(config, {}, 409));
    const { user } = await renderApp({ handleChat });
    const { dialog, composer, send } = await openChat(user);
    await user.type(composer, message);
    await user.click(send);
    await user.click(await dialog.findByRole('button', { name: 'Confirm' }));

    expect(await dialog.findByRole('alert')).toHaveTextContent('Send the expense again');
    expect(dialog.getByRole('textbox', { name: 'Describe your request' })).toBeEnabled();
    expect(dialog.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument();
    expect(handleChat.mock.calls.map(([request]) => request.url)).toEqual([messagePath, confirmPath]);
  });

  it('preserves the message after a model failure and allows it to be sent again', async () => {
    const handleChat = vi.fn<AxiosAdapter>()
      .mockImplementationOnce(async config => reply(config, {}, 503))
      .mockImplementationOnce(async config => reply(config, proposal));
    const { user } = await renderApp({ handleChat });
    const { dialog, composer, send } = await openChat(user);
    await user.type(composer, message);
    await user.click(send);

    expect(await dialog.findByRole('alert')).toHaveTextContent('Try again');
    expect(composer).toHaveValue(message);
    expect(dialog.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument();
    await user.click(send);
    expect(await dialog.findByRole('button', { name: 'Confirm' })).toBeEnabled();
    expect(handleChat.mock.calls.map(([request]) => JSON.parse(request.data).message)).toEqual([message, message]);
  });

  it('clears an expired session and redirects to sign-in after a 401', async () => {
    const handleChat: AxiosAdapter = async config => reply(config, {}, 401);
    const { user } = await renderApp({ handleChat });
    const { composer, send } = await openChat(user);
    await user.type(composer, message);
    await user.click(send);

    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible();
    expect(getAccessToken()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create a transaction or account' })).not.toBeInTheDocument();
  });

  function installMockAudioCapture({
    supportedTypes = ['audio/webm;codecs=opus', 'audio/webm'],
    getUserMediaImpl,
    chunks = [new Blob(['speech-bytes'], { type: 'audio/webm' })],
    failOnStart = false,
  }: {
    supportedTypes?: string[];
    getUserMediaImpl?: () => Promise<MediaStream>;
    chunks?: Blob[];
    failOnStart?: boolean;
  } = {}) {
    const originalMediaDevices = navigator.mediaDevices;
    const originalMediaRecorder = globalThis.MediaRecorder;
    const tracks: { stop: ReturnType<typeof vi.fn>; kind: string }[] = [];
    const recorders: FakeMediaRecorder[] = [];

    class FakeMediaRecorder extends EventTarget {
      static isTypeSupported = vi.fn((mime: string) => supportedTypes.includes(mime));

      state: RecordingState = 'inactive';
      mimeType: string;
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: ((event: Event) => void) | null = null;

      constructor(_stream: MediaStream, options?: MediaRecorderOptions) {
        super();
        this.mimeType = options?.mimeType || supportedTypes[0] || 'audio/webm';
        recorders.push(this);
      }

      start() {
        this.state = 'recording';
        if (failOnStart) {
          queueMicrotask(() => {
            const errEvent = new Event('error');
            this.onerror?.(errEvent);
            this.dispatchEvent(errEvent);
          });
        }
      }

      stop() {
        if (this.state === 'inactive') return;
        this.state = 'inactive';
        for (const chunk of chunks) {
          this.ondataavailable?.({ data: chunk });
        }
        this.onstop?.();
      }
    }

    const getUserMedia = vi.fn(async () => {
      if (getUserMediaImpl) {
        return getUserMediaImpl();
      }
      const track = { stop: vi.fn(), kind: 'audio' };
      tracks.push(track);
      return { getTracks: () => [track] } as unknown as MediaStream;
    });

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    Object.defineProperty(globalThis, 'MediaRecorder', {
      configurable: true,
      value: FakeMediaRecorder,
    });

    const cleanupAudio = () => {
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: originalMediaDevices,
      });
      Object.defineProperty(globalThis, 'MediaRecorder', {
        configurable: true,
        value: originalMediaRecorder,
      });
    };

    return { getUserMedia, tracks, recorders, cleanupAudio };
  }

  it('shows the microphone in every idle composer', async () => {
    const audio = installMockAudioCapture();
    try {
      const handleChat = vi.fn<AxiosAdapter>()
        .mockImplementationOnce(async config => reply(config, clarification))
        .mockImplementationOnce(async config => reply(config, proposal));
      const { user } = await renderApp({ handleChat });
      const { dialog, composer, send } = await openChat(user);

      // 1. New request composer (empty and with typed text)
      expect(dialog.getByRole('button', { name: 'Start dictation' })).toBeEnabled();
      await user.type(composer, 'Gastei R$ 45,90');
      expect(dialog.getByRole('button', { name: 'Start dictation' })).toBeEnabled();

      // 2. Clarification composer (empty and with typed text)
      await user.click(send);
      expect(await dialog.findByText('Which account should I use?')).toBeVisible();
      const clarificationInput = dialog.getByRole('textbox', { name: 'Describe your request' });
      expect(clarificationInput).toHaveValue('');
      expect(dialog.getByRole('button', { name: 'Start dictation' })).toBeEnabled();
      await user.type(clarificationInput, 'Carteira');
      expect(dialog.getByRole('button', { name: 'Start dictation' })).toBeEnabled();

      // 3. Expense preview correction composer (empty and with typed text)
      await user.click(dialog.getByRole('button', { name: 'Send' }));
      expect(await dialog.findByRole('button', { name: 'Confirm' })).toBeEnabled();
      const correctionInput = dialog.getByPlaceholderText('Describe a correction');
      expect(correctionInput).toHaveValue('');
      expect(dialog.getByRole('button', { name: 'Start dictation' })).toBeEnabled();
      await user.type(correctionInput, 'Na verdade foram 50');
      expect(dialog.getByRole('button', { name: 'Start dictation' })).toBeEnabled();
    } finally {
      audio.cleanupAudio();
    }
  });

  it('enters recording after permission', async () => {
    const audio = installMockAudioCapture();
    try {
      const { user } = await renderApp();
      const { dialog } = await openChat(user);

      await user.click(dialog.getByRole('button', { name: 'Start dictation' }));

      expect(audio.getUserMedia).toHaveBeenCalledWith({ audio: true });
      expect(await dialog.findByRole('status')).toHaveTextContent(/Recording/i);
      expect(dialog.getByRole('button', { name: 'Stop' })).toBeEnabled();
      expect(dialog.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    } finally {
      audio.cleanupAudio();
    }
  });

  it('stops and uploads one clip', async () => {
    const audio = installMockAudioCapture();
    try {
      const uploads: FormData[] = [];
      const handleChat = vi.fn<AxiosAdapter>(async config => {
        if (config.url === transcriptionPath) {
          uploads.push(config.data as FormData);
          return reply(config, { text: 'Gastei 30 reais no café' });
        }
        return reply(config, proposal);
      });
      const { user } = await renderApp({ handleChat });
      const { dialog } = await openChat(user);

      // Case 1: manual Stop
      await user.click(dialog.getByRole('button', { name: 'Start dictation' }));
      expect(await dialog.findByRole('button', { name: 'Stop' })).toBeEnabled();
      await user.click(dialog.getByRole('button', { name: 'Stop' }));

      await waitFor(() => expect(uploads).toHaveLength(1));
      expect(audio.tracks[0].stop).toHaveBeenCalledTimes(1);
      expect(uploads[0].get('audio')).toBeInstanceOf(Blob);

      // Case 2: reaching the 30-second recording limit
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        await user.click(dialog.getByRole('button', { name: 'Start dictation' }));
        expect(await dialog.findByRole('button', { name: 'Stop' })).toBeEnabled();
        await vi.advanceTimersByTimeAsync(30_000);

        await waitFor(() => expect(uploads).toHaveLength(2));
        expect(audio.tracks[1].stop).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      audio.cleanupAudio();
    }
  });

  it('appends a transcript to the draft', async () => {
    const audio = installMockAudioCapture();
    try {
      const transcripts = ['Gastei R$ 30,00', 'na Carteira', '123456789'];
      const handleChat = vi.fn<AxiosAdapter>(async config => {
        if (config.url === transcriptionPath) {
          return reply(config, { text: transcripts.shift() ?? '' });
        }
        return reply(config, proposal);
      });
      const { user } = await renderApp({ handleChat });
      const { dialog, composer } = await openChat(user);

      // Empty field receives transcript
      await user.click(dialog.getByRole('button', { name: 'Start dictation' }));
      await user.click(await dialog.findByRole('button', { name: 'Stop' }));
      await waitFor(() => expect(composer).toHaveValue('Gastei R$ 30,00'));

      // Existing text gets one space separator
      await user.click(dialog.getByRole('button', { name: 'Start dictation' }));
      await user.click(await dialog.findByRole('button', { name: 'Stop' }));
      await waitFor(() => expect(composer).toHaveValue('Gastei R$ 30,00 na Carteira'));

      // Exactly 1,000 combined characters fit (990 + 1 space + 9 = 1000)
      fireEvent.change(composer, { target: { value: 'a'.repeat(990) } });
      await user.click(dialog.getByRole('button', { name: 'Start dictation' }));
      await user.click(await dialog.findByRole('button', { name: 'Stop' }));
      await waitFor(() => expect((composer as HTMLInputElement).value).toHaveLength(1000));
      expect(composer).toHaveValue(`${'a'.repeat(990)} 123456789`);
      expect(dialog.queryByRole('alert')).not.toBeInTheDocument();
    } finally {
      audio.cleanupAudio();
    }
  });

  it('sends only after the user submits', async () => {
    const audio = installMockAudioCapture();
    try {
      const handleChat = vi.fn<AxiosAdapter>(async config => {
        if (config.url === transcriptionPath) {
          return reply(config, { text: 'Gastei R$ 40,00 no almoço' });
        }
        return reply(config, clarification);
      });
      const { user } = await renderApp({ handleChat });
      const { dialog, composer, send } = await openChat(user);

      await user.click(dialog.getByRole('button', { name: 'Start dictation' }));
      await user.click(await dialog.findByRole('button', { name: 'Stop' }));
      await waitFor(() => expect(composer).toHaveValue('Gastei R$ 40,00 no almoço'));

      expect(handleChat.mock.calls.filter(([req]) => req.url === messagePath)).toHaveLength(0);

      // Edit and submit via Send button
      await user.clear(composer);
      await user.type(composer, 'Gastei R$ 45,90 no almoço');
      await user.click(send);
      await waitFor(() =>
        expect(handleChat.mock.calls.filter(([req]) => req.url === messagePath)).toHaveLength(1),
      );
      expect(JSON.parse(handleChat.mock.calls[1][0].data).message).toBe('Gastei R$ 45,90 no almoço');

      // Dictate again, edit, and submit via Enter key
      await user.click(dialog.getByRole('button', { name: 'Start dictation' }));
      await user.click(await dialog.findByRole('button', { name: 'Stop' }));
      await waitFor(() => expect(composer).toHaveValue('Gastei R$ 40,00 no almoço'));
      await user.clear(composer);
      await user.type(composer, 'Carteira principal{Enter}');
      await waitFor(() =>
        expect(handleChat.mock.calls.filter(([req]) => req.url === messagePath)).toHaveLength(2),
      );
      expect(JSON.parse(handleChat.mock.calls[3][0].data).message).toBe('Carteira principal');
    } finally {
      audio.cleanupAudio();
    }
  });

  it('drops an abandoned recording or response', async () => {
    const audio = installMockAudioCapture();
    try {
      const resolvers: ((text: string) => void)[] = [];
      const handleChat = vi.fn<AxiosAdapter>(async config => {
        if (config.url === transcriptionPath) {
          return new Promise<AxiosResponse>(resolve => {
            resolvers.push(text => resolve(reply(config, { text })));
          });
        }
        return reply(config, { kind: 'ui_action', action: 'sign_out', message: 'Sign out' });
      });
      const { user } = await renderApp({ handleChat });
      let chat = await openChat(user);
      await user.type(chat.composer, 'Inicial');

      // 1. Cancel during recording
      await user.click(chat.dialog.getByRole('button', { name: 'Start dictation' }));
      await user.click(await chat.dialog.findByRole('button', { name: 'Cancel' }));
      expect(audio.tracks[0].stop).toHaveBeenCalledTimes(1);
      expect(resolvers).toHaveLength(0);
      expect(chat.composer).toHaveValue('Inicial');

      // 2. Close dialog during recording
      await user.click(chat.dialog.getByRole('button', { name: 'Start dictation' }));
      expect(await chat.dialog.findByRole('button', { name: 'Stop' })).toBeEnabled();
      await user.click(chat.dialog.getByRole('button', { name: 'Close chat' }));
      expect(audio.tracks[1].stop).toHaveBeenCalledTimes(1);
      expect(resolvers).toHaveLength(0);

      chat = await openChat(user);
      expect(chat.composer).toHaveValue('Inicial');

      // 3. Cancel during transcription
      await user.click(chat.dialog.getByRole('button', { name: 'Start dictation' }));
      await user.click(await chat.dialog.findByRole('button', { name: 'Stop' }));
      await waitFor(() => expect(resolvers).toHaveLength(1));
      await user.click(chat.dialog.getByRole('button', { name: 'Cancel' }));
      resolvers[0]('Texto atrasado cancelado');
      await new Promise(r => setTimeout(r, 20));
      expect(chat.composer).toHaveValue('Inicial');

      // 4. Close dialog during transcription and ignore late result on reopen
      await user.click(chat.dialog.getByRole('button', { name: 'Start dictation' }));
      await user.click(await chat.dialog.findByRole('button', { name: 'Stop' }));
      await waitFor(() => expect(resolvers).toHaveLength(2));
      await user.click(chat.dialog.getByRole('button', { name: 'Close chat' }));
      resolvers[1]('Texto atrasado fechado');
      await new Promise(r => setTimeout(r, 20));
      chat = await openChat(user);
      expect(chat.composer).toHaveValue('Inicial');

      // 5. Confirm sign-out while the microphone is still recording.
      await user.clear(chat.composer);
      await user.type(chat.composer, 'Sair da conta');
      await user.click(chat.send);
      const signOutDuringRecording = await chat.dialog.findByRole('button', { name: 'Sign out' });
      await user.click(chat.dialog.getByRole('button', { name: 'Start dictation' }));
      expect(await chat.dialog.findByRole('status')).toHaveTextContent('Recording');
      expect(audio.tracks[4].stop).not.toHaveBeenCalled();
      await user.click(signOutDuringRecording);
      expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible();
      expect(getAccessToken()).toBeNull();
      expect(audio.tracks[4].stop).toHaveBeenCalledTimes(1);
      expect(resolvers).toHaveLength(2);

      // 6. Confirm sign-out while transcription is pending, then reopen in a new session.
      resetRenderedApp();
      const secondApp = await renderApp({ handleChat });
      const secondChat = await openChat(secondApp.user);
      await secondApp.user.type(secondChat.composer, 'Sair da conta');
      await secondApp.user.click(secondChat.send);
      const signOutBtn = await secondChat.dialog.findByRole('button', { name: 'Sign out' });
      await secondApp.user.click(secondChat.dialog.getByRole('button', { name: 'Start dictation' }));
      await secondApp.user.click(await secondChat.dialog.findByRole('button', { name: 'Stop' }));
      await waitFor(() => expect(resolvers).toHaveLength(3));
      expect(audio.tracks[5].stop).toHaveBeenCalledTimes(1);
      await secondApp.user.click(signOutBtn);
      expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible();
      expect(getAccessToken()).toBeNull();
      expect(handleChat.mock.calls.filter(([config]) => config.url === transcriptionPath)[2][0].signal?.aborted).toBe(true);

      resetRenderedApp();
      const nextApp = await renderApp({ handleChat });
      const nextChat = await openChat(nextApp.user);
      await act(async () => resolvers[2]('Texto após logout'));
      expect(nextChat.composer).toHaveValue('');
    } finally {
      audio.cleanupAudio();
    }
  });

  it('preserves text on dictation failure', async () => {
    // 1. Denied permission
    let audio = installMockAudioCapture({
      getUserMediaImpl: async () => {
        throw new DOMException('Permission denied', 'NotAllowedError');
      },
    });
    try {
      const { user } = await renderApp();
      const { dialog, composer } = await openChat(user);
      await user.type(composer, 'Texto existente');
      await user.click(dialog.getByRole('button', { name: 'Start dictation' }));
      expect(await dialog.findByRole('alert')).toHaveTextContent(/permission|denied|microphone/i);
      expect(composer).toHaveValue('Texto existente');
      expect(composer).toBeEnabled();
    } finally {
      audio.cleanupAudio();
      resetRenderedApp();
    }

    // 2. Unavailable recording format
    audio = installMockAudioCapture({ supportedTypes: [] });
    try {
      const { user } = await renderApp();
      const { dialog, composer } = await openChat(user);
      await user.type(composer, 'Texto formato');
      await user.click(dialog.getByRole('button', { name: 'Start dictation' }));
      expect(await dialog.findByRole('alert')).toHaveTextContent(/not supported|format/i);
      expect(composer).toHaveValue('Texto formato');
      expect(composer).toBeEnabled();
    } finally {
      audio.cleanupAudio();
      resetRenderedApp();
    }

    // 3. Microphone recorder error
    audio = installMockAudioCapture({ failOnStart: true });
    try {
      const { user } = await renderApp();
      const { dialog, composer } = await openChat(user);
      await user.type(composer, 'Texto erro mic');
      await user.click(dialog.getByRole('button', { name: 'Start dictation' }));
      expect(await dialog.findByRole('alert')).toHaveTextContent(/microphone|record/i);
      expect(audio.tracks[0].stop).toHaveBeenCalledTimes(1);
      expect(composer).toHaveValue('Texto erro mic');
      expect(composer).toBeEnabled();
    } finally {
      audio.cleanupAudio();
      resetRenderedApp();
    }

    // 4. Upload error & 5. 1,001 combined characters
    audio = installMockAudioCapture();
    try {
      const handleChat = vi.fn<AxiosAdapter>()
        .mockImplementationOnce(async config => reply(config, {}, 503))
        .mockImplementationOnce(async config => reply(config, { text: '12345' }));
      const { user } = await renderApp({ handleChat });
      const { dialog, composer } = await openChat(user);
      await user.type(composer, 'Texto upload');

      await user.click(dialog.getByRole('button', { name: 'Start dictation' }));
      await user.click(await dialog.findByRole('button', { name: 'Stop' }));
      expect(await dialog.findByRole('alert')).toHaveTextContent(/transcribe|try again/i);
      expect(composer).toHaveValue('Texto upload');
      expect(composer).toBeEnabled();

      // 1,001 combined characters (995 + 1 space + 5 = 1001)
      const prior995 = 'b'.repeat(995);
      fireEvent.change(composer, { target: { value: prior995 } });
      await user.click(dialog.getByRole('button', { name: 'Start dictation' }));
      await user.click(await dialog.findByRole('button', { name: 'Stop' }));
      expect(await dialog.findByRole('alert')).toHaveTextContent(/1,000|limit|character/i);
      expect(composer).toHaveValue(prior995);
      expect(composer).toBeEnabled();
    } finally {
      audio.cleanupAudio();
    }
  });

  it('prevents overlapping dictation', async () => {
    const audio = installMockAudioCapture();
    try {
      let resolveUpload!: (res: AxiosResponse) => void;
      const handleChat = vi.fn<AxiosAdapter>(async config => {
        if (config.url === transcriptionPath) {
          return new Promise<AxiosResponse>(resolve => {
            resolveUpload = () => resolve(reply(config, { text: 'Almoço de hoje' }));
          });
        }
        return reply(config, proposal);
      });
      const { user } = await renderApp({ handleChat });
      const { dialog, composer } = await openChat(user);

      await user.click(dialog.getByRole('button', { name: 'Start dictation' }));
      await user.click(await dialog.findByRole('button', { name: 'Stop' }));

      expect(await dialog.findByRole('status')).toHaveTextContent('Transcribing…');
      const startBtn = dialog.getByRole('button', { name: 'Start dictation' });
      expect(startBtn).toBeDisabled();
      await user.click(startBtn);
      expect(audio.getUserMedia).toHaveBeenCalledTimes(1);

      resolveUpload(undefined as unknown as AxiosResponse);
      await waitFor(() => expect(composer).toHaveValue('Almoço de hoje'));
      expect(dialog.getByRole('button', { name: 'Start dictation' })).toBeEnabled();
    } finally {
      audio.cleanupAudio();
    }
  });

  it('sends a dictated standalone opening-balance reply with the pending account details', async () => {
    const pendingAccountStep = { kind: 'create_account', name: 'Mercado Pago', color: '#228BE6', accountType: 'CHECKING' };
    const handleChat: AxiosAdapter = async config => {
      if (config.url === transcriptionPath) {
        return reply(config, { text: 'Saldo inicial de 7 mil reais.' });
      }
      const input = JSON.parse(config.data);
      if (input.message === 'Saldo inicial de 7 mil reais.') {
        expect(input.queuedStep).toEqual(pendingAccountStep);
        expect(input.stepProgress).toBeUndefined();
        return reply(config, {
          kind: 'action_proposal', action: 'CREATE_ACCOUNT', proposalId: 'account-proposal',
          message: 'Review the new account.',
          fields: [{ label: 'Account', detail: 'Mercado Pago' }, { label: 'Opening balance', detail: 'R$ 7.000,00' }],
        });
      }
      return reply(config, { kind: 'notice', message: 'Include the opening balance for the new account.', pendingAccountStep });
    };
    const audio = installMockAudioCapture();
    try {
      const { user } = await renderApp({ handleChat });
      const { dialog, composer, send } = await openChat(user);
      await user.type(composer, 'Crie uma conta chamada Mercado Pago com a cor azul claro.');
      await user.click(send);
      expect(await dialog.findByText('Include the opening balance for the new account.')).toBeVisible();
      await user.click(dialog.getByRole('button', { name: 'Start dictation' }));
      await user.click(await dialog.findByRole('button', { name: 'Stop' }));
      await waitFor(() => expect(composer).toHaveValue('Saldo inicial de 7 mil reais.'));
      await user.click(send);
      expect(await dialog.findByRole('button', { name: 'Create account' })).toBeVisible();
      expect(dialog.getByText('R$ 7.000,00')).toBeVisible();
    } finally {
      audio.cleanupAudio();
    }
  });

  it('advances through a multi-action queue one confirmation at a time', async () => {
    const accounts = [account];
    const transactions: Transaction[] = [];
    const picPayAccount = {
      id: 'picpay-id',
      name: 'PicPay',
      type: 'CASH',
      initialBalance: 16000,
      currentBalance: 16000,
      color: '#40C057',
    };
    const queuedExpenseStep = {
      kind: 'create_expense' as const,
      name: 'Almoço',
      amountCents: 4590,
      dateText: '2026-11-18',
      accountName: 'PicPay',
      categoryName: 'Food',
    };

    const handleChat = vi.fn<AxiosAdapter>(async config => {
      if (config.url === '/transaction-chat/proposals/picpay-proposal/confirm') {
        accounts.push(picPayAccount);
        return reply(config, { action: 'CREATE_ACCOUNT', bankAccountId: picPayAccount.id });
      }
      if (config.url === '/transaction-chat/proposals/picpay-lunch-proposal/confirm') {
        transactions.push({
          id: 'picpay-lunch-tx',
          name: 'Almoço',
          value: 45.9,
          type: 'OUTCOME',
          bankAccountId: picPayAccount.id,
          categoryId: category.id,
          category,
          date: '2026-11-18T12:00:00.000Z',
        });
        return reply(config, { action: 'CREATE_EXPENSE', transactionId: 'picpay-lunch-tx' });
      }
      const body = JSON.parse(String(config.data));
      if (body.queuedStep) {
        return reply(config, {
          kind: 'proposal',
          action: 'CREATE_EXPENSE',
          proposalId: 'picpay-lunch-proposal',
          stepProgress: { current: 2, total: 2 },
          remainingSteps: [],
          preview: {
            name: 'Almoço',
            amountCents: 4590,
            date: '2026-11-18',
            account: 'PicPay',
            bankAccountId: picPayAccount.id,
            category: 'Food',
            categoryId: category.id,
          },
        });
      }
      return reply(config, {
        kind: 'action_proposal',
        action: 'CREATE_ACCOUNT',
        proposalId: 'picpay-proposal',
        message: 'Review the new account.',
        stepProgress: { current: 1, total: 2 },
        remainingSteps: [queuedExpenseStep],
        fields: [
          { label: 'Account', detail: 'PicPay' },
          { label: 'Type', detail: 'Cash' },
          { label: 'Opening balance', detail: 'R$ 16.000,00' },
          { label: 'Color', detail: '#40C057' },
        ],
      });
    });

    const { user, adapter } = await renderApp({ accounts, transactions, handleChat });
    const { dialog, composer, send } = await openChat(user);

    await user.type(
      composer,
      'Crie uma conta PicPay do tipo dinheiro na cor verde com saldo inicial de 16 mil reais e tire 45,90 reais dali para o almoço em 2026-11-18.',
    );
    await user.click(send);

    expect(await dialog.findByText('Step 1 of 2')).toBeVisible();
    const createAccountBtn = await dialog.findByRole('button', { name: 'Create account' });
    expect(accounts).toHaveLength(1);
    expect(transactions).toHaveLength(0);

    await user.click(createAccountBtn);

    expect(await dialog.findByText('Account created.')).toBeVisible();
    expect(await dialog.findByText('Step 2 of 2')).toBeVisible();
    const confirmExpenseBtn = await dialog.findByRole('button', { name: 'Confirm' });
    expect(accounts).toHaveLength(2);
    expect(transactions).toHaveLength(0);

    const step2Request = JSON.parse(String(handleChat.mock.calls[2][0].data));
    expect(step2Request).toMatchObject({
      queuedStep: queuedExpenseStep,
      remainingSteps: [],
      stepProgress: { current: 2, total: 2 },
    });
    expect(step2Request.message).toBeUndefined();

    const callsBeforeExpense = adapter.mock.calls.length;
    await user.click(confirmExpenseBtn);

    expect(await dialog.findByText('Expense recorded.')).toBeVisible();
    expect(dialog.queryByText(/Step \d+ of \d+/)).not.toBeInTheDocument();
    expect(transactions).toHaveLength(1);
    await waitFor(() => {
      const refreshed = adapter.mock.calls.slice(callsBeforeExpense).map(([config]) => config.url);
      expect(refreshed).toEqual(expect.arrayContaining(['/bank-accounts', '/transactions']));
    });
    await waitFor(() => expect(screen.getAllByText('PicPay').length).toBeGreaterThanOrEqual(3));
  });

  it('auto-advances past read-only and non-auth toggle steps in a queue', async () => {
    const queuedWriteStep = {
      kind: 'create_expense' as const,
      name: 'Café',
      amountCents: 1200,
      dateText: '2026-12-02',
      accountName: 'Carteira',
      categoryName: 'Food',
    };

    const handleChat = vi
      .fn<AxiosAdapter>()
      .mockImplementationOnce(async config =>
        reply(config, {
          kind: 'result',
          message: 'Total balance: R$ 100,00',
          rows: [{ label: 'Carteira', detail: 'R$ 100,00' }],
          stepProgress: { current: 1, total: 2 },
          remainingSteps: [queuedWriteStep],
        }),
      )
      .mockImplementationOnce(async config =>
        reply(config, {
          ...proposal,
          stepProgress: { current: 2, total: 2 },
          remainingSteps: [],
        }),
      )
      .mockImplementationOnce(async config =>
        reply(config, {
          kind: 'ui_action',
          action: 'hide_amounts',
          message: 'Amounts hidden.',
          stepProgress: { current: 1, total: 4 },
          remainingSteps: [
            { kind: 'show_amounts' },
            { kind: 'open_filters' },
            queuedWriteStep,
          ],
        }),
      )
      .mockImplementationOnce(async config => {
        expect(localStorage.getItem(storageKeys.VALUES_VISIBLE)).toBe('false');
        return reply(config, {
          kind: 'ui_action',
          action: 'show_amounts',
          message: 'Amounts shown.',
          stepProgress: { current: 2, total: 4 },
          remainingSteps: [{ kind: 'open_filters' }, queuedWriteStep],
        });
      })
      .mockImplementationOnce(async config =>
        reply(config, {
          kind: 'ui_action',
          action: 'open_filters',
          message: 'Filters opened.',
          stepProgress: { current: 3, total: 4 },
          remainingSteps: [queuedWriteStep],
        }),
      )
      .mockImplementationOnce(async config =>
        reply(config, {
          ...proposal,
          stepProgress: { current: 4, total: 4 },
          remainingSteps: [],
        }),
      );

    const { user } = await renderApp({ handleChat });
    const { dialog, composer, send } = await openChat(user);

    await user.type(composer, 'Mostre meu saldo e lance R$ 45,90 de almoço');
    await user.click(send);

    expect(await dialog.findByText('Total balance: R$ 100,00')).toBeVisible();
    expect(await dialog.findByText('Step 2 of 2')).toBeVisible();
    expect(await dialog.findByRole('button', { name: 'Confirm' })).toBeVisible();
    expect(screen.getByRole('dialog', { name: 'Fincheck chat' })).toBeVisible();

    await user.click(dialog.getByRole('button', { name: 'Cancel' }));

    const refreshedComposer = dialog.getByRole('textbox', { name: 'Describe your request' });
    const refreshedSend = dialog.getByRole('button', { name: 'Send' });
    await user.type(refreshedComposer, 'Esconda valores, mostre valores, abra filtros e lance almoço');
    await user.click(refreshedSend);

    const filtersModal = await screen.findByRole('dialog', { name: 'Filters' });
    expect(filtersModal).toBeVisible();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(filtersModal).not.toBeInTheDocument());

    expect(screen.getByRole('dialog', { name: 'Fincheck chat' })).toBeVisible();
    expect(await dialog.findByText('Amounts hidden.')).toBeVisible();
    expect(await dialog.findByText('Amounts shown.')).toBeVisible();
    expect(await dialog.findByText('Filters opened.')).toBeVisible();
    expect(await dialog.findByText('Step 4 of 4')).toBeVisible();
    expect(localStorage.getItem(storageKeys.VALUES_VISIBLE)).toBe('true');
  });

  it('cancels remaining queued actions while keeping earlier confirmed steps', async () => {
    const accounts = [account];
    const transactions: Transaction[] = [];
    const createdAccount = {
      id: 'mercado-pago-id',
      name: 'Mercado Pago',
      type: 'CASH',
      initialBalance: 500,
      currentBalance: 500,
      color: '#FAB005',
    };
    const queuedStep2 = {
      kind: 'create_expense' as const,
      name: 'Café',
      amountCents: 3000,
      dateText: '2026-12-02',
      accountName: 'Mercado Pago',
      categoryName: 'Food',
    };

    const queuedStep3 = { kind: 'get_balance' };
    const handleChat = vi.fn<AxiosAdapter>(async config => {
      if (config.url === '/transaction-chat/proposals/mp-account-proposal/confirm') {
        accounts.push(createdAccount);
        return reply(config, { action: 'CREATE_ACCOUNT', bankAccountId: createdAccount.id });
      }
      const body = JSON.parse(String(config.data));
      if (body.message === 'cancelar') {
        return reply(config, { kind: 'notice', message: 'Canceled remaining actions.' });
      }
      if (body.message === 'Mostre meu saldo') {
        return reply(config, { kind: 'result', message: 'Current balance displayed.', rows: [] });
      }
      if (body.queuedStep) {
        return reply(config, {
          ...proposal,
          proposalId: 'mp-expense-proposal',
          stepProgress: { current: 2, total: 3 },
          remainingSteps: [queuedStep3],
        });
      }
      if (body.message?.includes('sem valor')) {
        return reply(config, {
          kind: 'clarification',
          field: 'amountCents',
          message: 'How much did you spend in BRL?',
          draft: { name: 'Café' },
          stepProgress: { current: 1, total: 2 },
          remainingSteps: [queuedStep2],
        });
      }
      return reply(config, {
        kind: 'action_proposal',
        action: 'CREATE_ACCOUNT',
        proposalId: 'mp-account-proposal',
        message: 'Review the new account.',
        stepProgress: { current: 1, total: 3 },
        remainingSteps: [queuedStep2, queuedStep3],
        fields: [
          { label: 'Account', detail: 'Mercado Pago' },
          { label: 'Type', detail: 'Cash' },
          { label: 'Opening balance', detail: 'R$ 500,00' },
          { label: 'Color', detail: '#FAB005' },
        ],
      });
    });

    const { user } = await renderApp({ accounts, transactions, handleChat });
    const { dialog, composer, send } = await openChat(user);

    await user.type(composer, 'Crie conta Mercado Pago e lance café');
    await user.click(send);

    await user.click(await dialog.findByRole('button', { name: 'Create account' }));
    expect(await dialog.findByText('Account created.')).toBeVisible();
    expect(accounts).toHaveLength(2);

    expect(await dialog.findByText('Step 2 of 3')).toBeVisible();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));

    expect(await dialog.findByText('Canceled remaining actions.')).toBeVisible();
    expect(dialog.queryByText(/Step \d+ of \d+/)).not.toBeInTheDocument();
    expect(accounts).toHaveLength(2);
    expect(transactions).toHaveLength(0);
    expect(
      handleChat.mock.calls.some(([req]) => req.url === '/transaction-chat/proposals/mp-expense-proposal/confirm'),
    ).toBe(false);

    const nextComposer = dialog.getByRole('textbox', { name: 'Describe your request' });
    const nextSend = dialog.getByRole('button', { name: 'Send' });
    expect(handleChat).toHaveBeenCalledTimes(3);
    await user.type(nextComposer, 'Gastei sem valor e mostre saldo');
    await user.click(nextSend);
    expect(await dialog.findByText('Step 1 of 2')).toBeVisible();
    expect(await dialog.findByText('How much did you spend in BRL?')).toBeVisible();
    expect(JSON.parse(String(handleChat.mock.lastCall?.[0].data))).toEqual({
      sessionId: 'test-session-1',
      expectedRevision: 3,
      message: 'Gastei sem valor e mostre saldo', timeZone: expect.any(String),
    });

    await user.type(dialog.getByRole('textbox', { name: 'Describe your request' }), 'cancelar');
    await user.click(dialog.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(dialog.getAllByText('Canceled remaining actions.')).toHaveLength(2));
    expect(handleChat).toHaveBeenCalledTimes(5);
    expect(dialog.queryByText(/Step \d+ of \d+/)).not.toBeInTheDocument();
    await user.type(dialog.getByRole('textbox', { name: 'Describe your request' }), 'Mostre meu saldo');
    await user.click(dialog.getByRole('button', { name: 'Send' }));
    expect(await dialog.findByText('Current balance displayed.')).toBeVisible();
    expect(JSON.parse(String(handleChat.mock.lastCall?.[0].data))).toEqual({
      sessionId: 'test-session-1',
      expectedRevision: 5,
      message: 'Mostre meu saldo', timeZone: expect.any(String),
    });
  });

  it('halts the action queue when confirming a step fails', async () => {
    const handleChat = vi.fn<AxiosAdapter>(async config => {
      if (config.url === '/transaction-chat/proposals/stale-step1/confirm') {
        return reply(config, { message: 'The preview expired.' }, 409);
      }
      return reply(config, {
        ...proposal,
        proposalId: 'stale-step1',
        stepProgress: { current: 1, total: 2 },
        remainingSteps: [{ kind: 'get_balance' }],
      });
    });

    const { user } = await renderApp({ handleChat });
    const { dialog, composer, send } = await openChat(user);

    await user.type(composer, 'Gastei R$ 45,90 no almoço e mostre meu saldo');
    await user.click(send);

    expect(await dialog.findByText('Step 1 of 2')).toBeVisible();
    await user.click(await dialog.findByRole('button', { name: 'Confirm' }));

    expect(await dialog.findByRole('alert')).toHaveTextContent('This preview expired or changed. Send the expense again.');
    expect(dialog.queryByText(/Step \d+ of \d+/)).not.toBeInTheDocument();
    expect(handleChat).toHaveBeenCalledTimes(2);
  });
});

describe('Dashboard', () => {
  it('keeps a manual expense after canceling deletion and restores the balance when deletion is confirmed', async () => {
    const { user, adapter } = await renderApp({ transactions: [expense] });
    const row = await screen.findByRole('button', { name: /Almoço/ });
    await waitFor(() => expect(screen.getAllByText(/^R\$\s*54,10$/)).toHaveLength(2));
    await user.click(row);

    const edit = () => within(screen.getByRole('dialog', { name: 'Edit Expense' }));
    await user.click(edit().getByRole('button', { name: 'Delete transaction' }));
    const deletion = () => within(screen.getByRole('dialog', { name: 'Delete transaction' }));
    expect(deletion().getByText('Are you sure you want to delete this transaction?')).toBeVisible();
    await user.click(deletion().getByRole('button', { name: 'Cancel' }));

    const deletionRequests = () => adapter.mock.calls.filter(([request]) => request.method === 'delete');
    expect(deletionRequests()).toHaveLength(0);
    await user.click(edit().getByRole('button', { name: 'Delete transaction' }));
    await user.click(deletion().getByRole('button', { name: 'Yes, delete' }));

    expect(await screen.findByText('No transactions found')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Almoço/ })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByText(/^R\$\s*100,00$/)).toHaveLength(2));
    expect(deletionRequests().map(([request]) => request.url)).toEqual(['/transactions/expense']);
  });

  it('redirects a signed-out visitor without loading private financial data', async () => {
    const { adapter } = await renderApp({ signedIn: false });

    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible();
    expect(
      adapter.mock.calls.every(
        ([config]) => config.url === '/auth/refresh' || config.url === '/auth/providers',
      ),
    ).toBe(true);
  });

  it('filters the displayed transactions to expenses and can return to all transactions', async () => {
    const { user } = await renderApp({ transactions: [expense, income] });
    expect(await screen.findByRole('button', { name: /Almoço/ })).toBeVisible();
    expect(screen.getByRole('button', { name: /Freelance/ })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Transactions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Expenses' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: /Freelance/ })).not.toBeInTheDocument());
    expect(await screen.findByRole('button', { name: /Almoço/ })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Expenses' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Transactions' }));
    expect(await screen.findByRole('button', { name: /Freelance/ })).toBeVisible();
  });
});
