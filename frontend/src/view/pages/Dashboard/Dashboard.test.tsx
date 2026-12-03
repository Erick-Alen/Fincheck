import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError } from 'axios';
import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '@/app/context/AuthContext';
import { storageKeys } from '@/app/config/storageKeys';
import type { Transaction } from '@/app/entities/Transaction';
import { httpClient } from '@/app/services/httpClient';
import { Router } from '@/router';

const account = {
  id: 'cash-account',
  name: 'Carteira',
  type: 'CASH',
  initialBalance: 100,
  currentBalance: 100,
  color: '#16836b',
};

const category = { id: 'food', name: 'Alimentação', icon: 'food', type: 'OUTCOME' };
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
const confirmPath = '/transaction-chat/proposals/expense-proposal/confirm';
const message = 'Gastei R$ 45,90 no almoço ontem';
const draft = { name: 'Almoço', amountCents: 4590, dateText: '2026-12-02' };

const clarification = {
  kind: 'clarification',
  field: 'accountName',
  message: 'Em qual conta devo registrar a despesa?',
  options: [{ id: account.id, name: account.name }],
  draft,
};

const proposal = {
  kind: 'proposal',
  proposalId: 'expense-proposal',
  preview: {
    name: 'Almoço',
    amountCents: 4590,
    date: '2026-12-02',
    account: 'Carteira',
    category: 'Alimentação',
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
  handleChat,
}: {
  signedIn?: boolean;
  transactions?: Transaction[];
  handleChat?: AxiosAdapter;
} = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const originalAdapter = httpClient.defaults.adapter;
  const adapter = vi.fn<AxiosAdapter>(async config => {
    if (config.url === '/users/me') {
      return reply(config, { name: 'Fincheck Test', email: 'fincheck@example.test' });
    }
    if (config.url === '/bank-accounts') {
      const currentBalance = transactions.some(transaction => transaction.id === expense.id) ? 54.1 : 100;
      return reply(config, [{ ...account, currentBalance }]);
    }
    if (config.url === '/transactions' && config.method === 'get') {
      const type = config.params?.type;
      return reply(config, type ? transactions.filter(transaction => transaction.type === type) : transactions);
    }
    if (config.url === '/categories') {
      return reply(config, [category]);
    }
    if (config.url === `/transactions/${expense.id}` && config.method === 'delete') {
      const index = transactions.findIndex(transaction => transaction.id === expense.id);
      if (index === -1) {
        return reply(config, {}, 404);
      }
      transactions.splice(index, 1);
      return reply(config, undefined, 204);
    }
    if (handleChat && config.method === 'post' && config.url?.startsWith('/transaction-chat/')) {
      return handleChat(config);
    }
    throw new Error(`Unconfigured API request: ${config.method} ${config.url}`);
  });
  httpClient.defaults.adapter = adapter;

  if (signedIn) {
    localStorage.setItem(storageKeys.ACCESS_TOKEN, 'fixture-token');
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
    client.clear();
    httpClient.defaults.adapter = originalAdapter;
  };
  // The router loads Dashboard and Login lazily on a cold start.
  if (signedIn) {
    await screen.findByRole('button', { name: 'Registrar via chat' }, { timeout: 3000 });
  } else {
    await screen.findByRole('heading', { name: 'Entre em sua conta' }, { timeout: 3000 });
  }
  return { adapter, user: userEvent.setup() };
}

let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  restore = undefined;
});

async function openChat(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Registrar via chat' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Registrar despesa' }));
  return {
    dialog,
    composer: dialog.getByRole('textbox', { name: 'Descreva a despesa' }),
    send: dialog.getByRole('button', { name: 'Enviar' }),
  };
}

describe('Expense chat', () => {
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

    await screen.findByText('Não encontramos nenhuma Transação!');
    await waitFor(() => expect(screen.getAllByText(/^R\$\s*100,00$/)).toHaveLength(2));
    const { dialog, composer, send } = await openChat(user);
    expect(composer).toHaveValue('');
    expect(send).toBeDisabled();
    await user.type(composer, message);
    await user.click(send);

    expect(await dialog.findByText(clarification.message)).toBeVisible();
    expect(dialog.queryByRole('button', { name: 'Confirmar' })).not.toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: account.name }));
    const confirm = await dialog.findByRole('button', { name: 'Confirmar' });
    for (const value of ['Almoço', /^R\$\s*45,90$/, '02/12/2026', 'Alimentação']) {
      expect(dialog.getByText(value, { exact: true })).toBeVisible();
    }
    expect(handleChat.mock.calls.map(([request]) => request.url)).toEqual([messagePath, messagePath]);

    await user.click(confirm);
    expect(await dialog.findByText('Despesa registrada.')).toBeVisible();
    await user.click(dialog.getByRole('button', { name: 'Fechar chat' }));

    expect(await screen.findByRole('button', { name: /Almoço/ })).toBeVisible();
    await waitFor(() => expect(screen.getAllByText(/^R\$\s*54,10$/)).toHaveLength(2));
    expect(screen.getByRole('button', { name: 'Registrar via chat' })).toHaveFocus();
    expect(handleChat.mock.calls.map(([request]) => request.url)).toEqual([messagePath, messagePath, confirmPath]);
  });

  it('cancels a preview without committing and starts the next request without the previous draft', async () => {
    const handleChat = vi.fn<AxiosAdapter>(async config => reply(config, proposal));
    const { user } = await renderApp({ handleChat });
    const { dialog, composer, send } = await openChat(user);
    await user.type(composer, message);
    await user.click(send);
    await user.click(await dialog.findByRole('button', { name: 'Cancelar' }));

    const newComposer = dialog.getByRole('textbox', { name: 'Descreva a despesa' });
    expect(newComposer).toHaveValue('');
    expect(dialog.queryByRole('button', { name: 'Confirmar' })).not.toBeInTheDocument();
    await user.type(newComposer, 'Paguei a internet');
    await user.click(dialog.getByRole('button', { name: 'Enviar' }));
    await dialog.findByRole('button', { name: 'Confirmar' });
    expect(handleChat.mock.calls.map(([request]) => request.url)).toEqual([messagePath, messagePath]);
    expect(JSON.parse(handleChat.mock.calls[1][0].data)).not.toHaveProperty('draft');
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
    const confirm = await dialog.findByRole('button', { name: 'Confirmar' });
    await user.click(confirm);

    expect(dialog.getByRole('status')).toHaveTextContent('Confirmando despesa');
    expect(confirm).toBeDisabled();
    expect(dialog.getByRole('button', { name: 'Cancelar' })).toBeDisabled();
    respondToConfirmation?.();

    expect(await dialog.findByRole('alert')).toHaveTextContent('Tente confirmar novamente');
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    expect(await dialog.findByText('Despesa registrada.')).toBeVisible();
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
    await user.click(await dialog.findByRole('button', { name: 'Confirmar' }));

    expect(await dialog.findByRole('alert')).toHaveTextContent('Envie a despesa novamente');
    expect(dialog.getByRole('textbox', { name: 'Descreva a despesa' })).toBeEnabled();
    expect(dialog.queryByRole('button', { name: 'Confirmar' })).not.toBeInTheDocument();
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

    expect(await dialog.findByRole('alert')).toHaveTextContent('Tente novamente');
    expect(composer).toHaveValue(message);
    expect(dialog.queryByRole('button', { name: 'Confirmar' })).not.toBeInTheDocument();
    await user.click(send);
    expect(await dialog.findByRole('button', { name: 'Confirmar' })).toBeEnabled();
    expect(handleChat.mock.calls.map(([request]) => JSON.parse(request.data).message)).toEqual([message, message]);
  });

  it('clears an expired session and redirects to sign-in after a 401', async () => {
    const handleChat: AxiosAdapter = async config => reply(config, {}, 401);
    const { user } = await renderApp({ handleChat });
    const { composer, send } = await openChat(user);
    await user.type(composer, message);
    await user.click(send);

    expect(await screen.findByRole('heading', { name: 'Entre em sua conta' })).toBeVisible();
    expect(localStorage.getItem(storageKeys.ACCESS_TOKEN)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Registrar via chat' })).not.toBeInTheDocument();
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

    expect(await screen.findByText('Não encontramos nenhuma Transação!')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Almoço/ })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByText(/^R\$\s*100,00$/)).toHaveLength(2));
    expect(deletionRequests().map(([request]) => request.url)).toEqual(['/transactions/expense']);
  });

  it('redirects a signed-out visitor without loading private financial data', async () => {
    const { adapter } = await renderApp({ signedIn: false });

    expect(await screen.findByRole('heading', { name: 'Entre em sua conta' })).toBeVisible();
    expect(adapter).not.toHaveBeenCalled();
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
