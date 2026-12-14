import { useEffect, useRef, useState } from 'react';
import type { FormEvent, RefObject } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Cross2Icon } from '@radix-ui/react-icons';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { isAxiosError } from 'axios';
import { formatDate } from '@/app/utils/formatDate';
import { QUERY_KEYS } from '@/app/config/constants';
import { useAuth } from '@/app/hooks/useAuth';
import { expenseChatService } from '@/app/services/expenseChatService';
import type {
  ActionProposal, ActionSelection, ChatRow, Clarification, DashboardChatReply, ExpenseDraft, ExpenseProposal, ExpenseSelection,
} from '@/app/services/expenseChatService';
import { routes } from '@/router/routes';
import { Button } from '@/view/components/Button';
import { NewAccountForm } from '../../modals/NewAccountModal/NewAccountForm';
import { useDashboard } from '../DashboardContext/useDashboardContext';
import { ExpenseDetailsForm } from './ExpenseDetailsForm';

type Entry = { speaker: 'user' | 'assistant'; text: string; rows?: ChatRow[] };
type Proposal = ExpenseProposal | ActionProposal;

const confirmation: Record<Proposal['action'], { label: string; done: string }> = {
  CREATE_EXPENSE: { label: 'Confirm', done: 'Expense recorded.' },
  DELETE_EXPENSE: { label: 'Delete expense', done: 'Expense deleted.' },
  CREATE_INCOME: { label: 'Record income', done: 'Income recorded.' },
  UPDATE_TRANSACTION: { label: 'Save changes', done: 'Transaction updated.' },
  DELETE_INCOME: { label: 'Delete income', done: 'Income deleted.' },
  CREATE_ACCOUNT: { label: 'Create account', done: 'Account created.' },
  UPDATE_ACCOUNT: { label: 'Save changes', done: 'Account updated.' },
  DELETE_ACCOUNT: { label: 'Delete account', done: 'Account deleted.' },
};

const formatBrl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

function ProposalPreview({ proposal }: { proposal: Proposal }) {
  const fields = proposal.kind === 'action_proposal' ? proposal.fields : [
    { label: 'Expense', detail: proposal.preview.name },
    { label: 'Amount', detail: formatBrl.format(proposal.preview.amountCents / 100) },
    { label: 'Date', detail: formatDate(new Date(`${proposal.preview.date}T12:00:00Z`), 'UTC') },
    { label: 'Account', detail: proposal.preview.account },
    { label: 'Category', detail: proposal.preview.category ?? 'Uncategorized' },
  ];
  return (
    <dl className='grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 break-words rounded-2xl bg-teal-50 p-4 text-sm text-gray-800'>
      {fields.map(field => (
        <div key={field.label} className='contents'>
          <dt>{field.label}</dt><dd>{field.detail}</dd>
        </div>
      ))}
    </dl>
  );
}

type ExpenseChatProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocusRef: RefObject<HTMLButtonElement>;
};

export function ExpenseChat({ open, onOpenChange, returnFocusRef }: ExpenseChatProps) {
  const [message, setMessage] = useState('');
  const [creatingAccount, setCreatingAccount] = useState(false);
  const [editing, setEditing] = useState(false);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [followUp, setFollowUp] = useState<Clarification | ExpenseSelection | ActionSelection | DashboardChatReply>();
  const [proposal, setProposal] = useState<Proposal>();
  const [pending, setPending] = useState<'message' | 'confirm'>();
  const [error, setError] = useState('');
  const conversation = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();
  const { signOut } = useAuth();
  const navigate = useNavigate();
  const { setAmountsVisible, setIsFiltersModalOpen } = useDashboard();
  const clarification = followUp?.kind === 'clarification' ? followUp : undefined;
  const selection = followUp?.kind === 'expense_selection' ? followUp : undefined;
  const deleting = proposal?.action.startsWith('DELETE_');

  useEffect(() => {
    const log = conversation.current;
    if (log) {
      log.scrollTop = log.scrollHeight;
    }
  }, [entries, followUp, proposal, pending, editing]);

  function changeOpen(next: boolean) {
    if (pending || creatingAccount) {
      return;
    }
    onOpenChange(next);
  }

  async function prepare(input: { label?: string; message?: string; draft?: ExpenseDraft; deleteExpenseId?: string }) {
    if (pending || (proposal && !editing && !(proposal.action === 'CREATE_EXPENSE' && input.message))) {
      return;
    }

    setPending('message');
    setError('');
    try {
      const reply = await expenseChatService.prepare({
        correction: proposal?.action === 'CREATE_EXPENSE' && Boolean(input.message) ? true : undefined,
        message: input.message,
        draft: input.draft,
        missingField: input.deleteExpenseId ? undefined : clarification?.field,
        deleteExpenseId: input.deleteExpenseId,
      });
      const replyText = reply.kind === 'proposal'
        ? (reply.action === 'DELETE_EXPENSE' ? 'Review the expense to delete.' :
          editing ? 'Review the updated expense before confirming.' : 'Review the expense before confirming.')
        : reply.message;
      setEntries(previous => [
        ...previous,
        ...(input.label ? [{ speaker: 'user' as const, text: input.label }] : []),
        { speaker: 'assistant', text: replyText, rows: reply.kind === 'result' ? reply.rows : undefined },
      ]);
      setEditing(false);
      setMessage('');
      setFollowUp(reply.kind === 'clarification' || reply.kind === 'expense_selection' ||
        reply.kind === 'action_options' || reply.kind === 'ui_action' ? reply : undefined);
      setProposal(reply.kind === 'proposal' || reply.kind === 'action_proposal' ? reply : undefined);
    } catch (failure) {
      const status = isAxiosError(failure) ? failure.response?.status : undefined;
      if (status === 401) {
        signOut();
      } else {
        setError(status === 429
          ? 'Message limit reached. Try again shortly.'
          : 'Could not prepare the expense. Try again.');
      }
    } finally {
      setPending(undefined);
    }
  }

  async function confirm() {
    if (!proposal || pending || editing) {
      return;
    }
    setPending('confirm');
    setError('');
    try {
      await expenseChatService.confirm(proposal.proposalId);
      setProposal(undefined);
      setEntries(previous => [...previous, { speaker: 'assistant', text: confirmation[proposal.action].done }]);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.TRANSACTIONS }),
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.BANK_ACCOUNTS }),
      ]);
    } catch (failure) {
      const status = isAxiosError(failure) ? failure.response?.status : undefined;
      if (status === 401) {
        signOut();
      } else if (status === 404 || status === 409) {
        setProposal(undefined);
        setError('This preview expired or changed. Send the expense again.');
      } else {
        setError('Could not verify the confirmation. Try confirming again.');
      }
    } finally {
      setPending(undefined);
    }
  }

  function runDashboardAction(action: DashboardChatReply['action']) {
    changeOpen(false);
    switch (action) {
      case 'show_amounts':
      case 'hide_amounts':
        setAmountsVisible(action === 'show_amounts');
        break;
      case 'open_filters':
        setIsFiltersModalOpen(true);
        break;
      case 'sign_out':
      case 'sign_in':
      case 'register':
        signOut();
        if (action !== 'sign_out') {
          navigate(action === 'register' ? routes.register : routes.login, { replace: true });
        }
        break;
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = message.trim();
    if (text) {
      const draft = proposal?.kind === 'proposal' && proposal.action === 'CREATE_EXPENSE'
        ? {
          name: proposal.preview.name, amountCents: proposal.preview.amountCents, dateText: proposal.preview.date,
          accountName: proposal.preview.account, categoryName: proposal.preview.category,
          bankAccountId: proposal.preview.bankAccountId, categoryId: proposal.preview.categoryId,
        }
        : clarification?.draft;
      void prepare({ label: text, message: text, draft });
    }
  }

  const composer = (
    <form onSubmit={submit} className='flex gap-2'>
      <input aria-label='Describe your request' placeholder={proposal ? 'Describe a correction' : 'Describe your request'} value={message} maxLength={1000}
        disabled={!!pending} onChange={event => setMessage(event.target.value)}
        className='min-w-0 flex-1 rounded-2xl border border-gray-300 px-3 text-sm focus:border-teal-700 focus:outline-none' />
      <Button type='submit' aria-label='Send' isPending={pending === 'message'} disabled={!message.trim() || !!pending} className='px-4'>Send</Button>
    </form>
  );

  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className='fixed inset-0 z-50 bg-black/60' />
        <Dialog.Content onCloseAutoFocus={event => {
          event.preventDefault();
          returnFocusRef.current?.focus();
        }} className='fixed left-1/2 top-1/2 z-50 flex max-h-[90dvh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col gap-4 rounded-3xl bg-white p-5 shadow-xl sm:p-6'>
          <div className='flex items-center justify-between gap-4'>
            <Dialog.Title className='text-lg font-bold text-gray-900'>Fincheck chat</Dialog.Title>
            <Dialog.Close aria-label='Close chat' className='rounded-lg p-2 text-gray-700 hover:bg-gray-100' disabled={!!pending || creatingAccount}>
              <Cross2Icon />
            </Dialog.Close>
          </div>
          <Dialog.Description className='sr-only'>View or manage accounts and transactions. Review any changes before confirming.</Dialog.Description>

          <div ref={conversation} role='log' aria-label='Expense conversation' hidden={editing} className='min-h-24 space-y-2 overflow-y-auto'>
            {!entries.length && <p className='rounded-2xl bg-gray-50 p-3 text-sm text-gray-700'>
              Try “I spent R$ 45,90 on lunch yesterday” or “How much did I spend last month?”
            </p>}
            {entries.map((entry, index) => (
              <div key={index} className={`w-fit max-w-full break-words rounded-2xl px-3 py-2 text-sm ${entry.speaker === 'user' ? 'ml-auto bg-teal-900 text-white' : 'bg-gray-100 text-gray-800'}`}>
                <p>{entry.text}</p>
                {!!entry.rows?.length && (
                  <ul className='mt-2 divide-y divide-gray-200'>
                    {entry.rows.map((row, rowIndex) => (
                      <li key={rowIndex} className='py-1'>
                        <p className='font-medium'>{row.label}</p>
                        {row.detail && <p className='text-xs'>{row.detail}</p>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
            {clarification?.options?.map(option => (
              <Button key={option.id} type='button' variant='ghost' className='max-w-full text-sm' disabled={!!pending}
                onClick={() => {
                  const field = clarification.field === 'accountName' ? 'bankAccountId' : 'categoryId';
                  void prepare({ label: option.name, draft: { ...clarification.draft, [field]: option.id } });
                }}>
                {option.name}
              </Button>
            ))}
            {clarification?.action === 'create_account' && !creatingAccount && (
              <Button type='button' variant='ghost' className='h-9 px-4 text-sm' disabled={!!pending}
                onClick={() => setCreatingAccount(true)}>
                Create an account
              </Button>
            )}
            {selection && (
              <ul className='space-y-2'>
                {selection.options.map(option => (
                  <li key={option.id}>
                    <Button type='button' variant='ghost' className='h-auto w-full flex-col items-start gap-1 px-4 py-2 text-left text-sm'
                      disabled={!!pending} onClick={() => void prepare({ label: option.name, deleteExpenseId: option.id })}>
                      <span>{option.name} · {formatBrl.format(option.amountCents / 100)}</span>
                      <span className='text-xs text-gray-700'>{formatDate(new Date(`${option.date}T12:00:00Z`), 'UTC')} · {option.account}</span>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {followUp?.kind === 'action_options' && (
              <ul className='space-y-2'>
                {followUp.options.map(option => (
                  <li key={option.proposalId}>
                    <Button type='button' variant='ghost' className='h-auto w-full justify-start px-4 py-2 text-left text-sm'
                      disabled={!!pending} onClick={() => {
                        setFollowUp(undefined);
                        setProposal(option);
                        setEntries(previous => [...previous, { speaker: 'assistant', text: option.message }]);
                      }}>
                      {option.fields.map(field => field.detail).join(' · ')}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {followUp?.kind === 'ui_action' && (
              <Button type='button' variant='ghost' className='h-auto py-2 text-sm' disabled={!!pending}
                onClick={() => runDashboardAction(followUp.action)}>
                {followUp.message}
              </Button>
            )}
            {proposal && <ProposalPreview proposal={proposal} />}
          </div>

          {pending && <p role='status' className='text-sm text-gray-700'>{pending === 'message' ? 'Preparing response…' : 'Confirming change…'}</p>}
          {error && <p role='alert' className='text-sm text-red-700'>{error}</p>}

          {creatingAccount && clarification ? (
            <div className='min-h-0 overflow-y-auto border-t border-gray-200 p-1 pt-4'>
              <h3 className='mb-3 text-base font-semibold text-gray-900'>New account</h3>
              <NewAccountForm
                onCancel={() => setCreatingAccount(false)}
                onCreated={account => {
                  const draft = { ...clarification.draft, bankAccountId: account.id };
                  setCreatingAccount(false);
                  setFollowUp({
                    ...clarification,
                    action: undefined,
                    options: [account],
                    draft,
                  });
                  void prepare({ label: account.name, draft });
                }}
              />
            </div>
          ) : proposal?.action === 'CREATE_EXPENSE' && editing ? (
            <ExpenseDetailsForm
              preview={proposal.preview}
              pending={!!pending}
              onReview={draft => void prepare({ draft })}
              onCancel={() => {
                setError('');
                setEditing(false);
              }}
            />
          ) : proposal ? (
            <>
            <div className='flex flex-wrap justify-end gap-2'>
              <Button type='button' variant='ghost' disabled={!!pending} onClick={() => {
                setProposal(undefined);
                setFollowUp(undefined);
                setMessage('');
                setError('');
                setEntries(previous => [...previous, { speaker: 'assistant', text: deleting ? 'Deletion canceled.' :
                  proposal.action === 'CREATE_EXPENSE' ? 'Expense canceled.' : 'Change canceled.' }]);
              }}>Cancel</Button>
              {proposal.action === 'CREATE_EXPENSE' && <Button type='button' variant='ghost' disabled={!!pending} onClick={() => {
                setError('');
                setEditing(true);
              }}>Edit details</Button>}
              <Button type='button' aria-label={confirmation[proposal.action].label} variant={deleting ? 'danger' : undefined}
                isPending={pending === 'confirm'} onClick={() => void confirm()}>{confirmation[proposal.action].label}</Button>
            </div>
            {proposal.action === 'CREATE_EXPENSE' && composer}
            </>
          ) : (
            composer
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
