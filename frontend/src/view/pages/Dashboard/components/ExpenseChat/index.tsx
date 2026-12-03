import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Cross2Icon } from '@radix-ui/react-icons';
import { useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { QUERY_KEYS } from '@/app/config/constants';
import { useAuth } from '@/app/hooks/useAuth';
import { expenseChatService } from '@/app/services/expenseChatService';
import type { Clarification, ExpenseDraft, ExpenseProposal } from '@/app/services/expenseChatService';
import { Button } from '@/view/components/Button';

type Entry = { speaker: 'user' | 'assistant'; text: string };

const formatBrl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

function ProposalPreview({ proposal }: { proposal: ExpenseProposal }) {
  const { name, amountCents, date, account, category } = proposal.preview;
  return (
    <dl className='grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 break-words rounded-2xl bg-teal-50 p-4 text-sm text-gray-800'>
      <dt>Despesa</dt><dd className='font-semibold'>{name}</dd>
      <dt>Valor</dt><dd>{formatBrl.format(amountCents / 100)}</dd>
      <dt>Data</dt><dd>{date.split('-').reverse().join('/')}</dd>
      <dt>Conta</dt><dd>{account}</dd>
      <dt>Categoria</dt><dd>{category}</dd>
    </dl>
  );
}

export function ExpenseChat() {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState('');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [clarification, setClarification] = useState<Clarification>();
  const [proposal, setProposal] = useState<ExpenseProposal>();
  const [pending, setPending] = useState<'message' | 'confirm'>();
  const [error, setError] = useState('');
  const conversation = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();
  const { signOut } = useAuth();

  useEffect(() => {
    const log = conversation.current;
    if (log) {
      log.scrollTop = log.scrollHeight;
    }
  }, [entries, clarification, proposal, pending]);

  function changeOpen(next: boolean) {
    if (pending) {
      return;
    }
    if (!next) {
      setEntries([]);
      setMessage('');
      setProposal(undefined);
      setClarification(undefined);
      setError('');
    }
    setOpen(next);
  }

  async function prepare(input: { label: string; message?: string; draft?: ExpenseDraft }) {
    if (pending || proposal) {
      return;
    }

    setPending('message');
    setError('');
    try {
      const reply = await expenseChatService.prepare({
        message: input.message,
        draft: input.draft,
        missingField: clarification?.field,
      });
      setEntries(previous => [
        ...previous,
        { speaker: 'user', text: input.label },
        { speaker: 'assistant', text: reply.kind === 'proposal' ? 'Confira a despesa antes de confirmar.' : reply.message },
      ]);
      setMessage('');
      setClarification(reply.kind === 'clarification' ? reply : undefined);
      setProposal(reply.kind === 'proposal' ? reply : undefined);
    } catch (failure) {
      const status = isAxiosError(failure) ? failure.response?.status : undefined;
      if (status === 401) {
        signOut();
      } else {
        setError(status === 429
          ? 'Limite de mensagens atingido. Tente de novo em instantes.'
          : 'Não consegui preparar a despesa. Tente novamente.');
      }
    } finally {
      setPending(undefined);
    }
  }

  async function confirm() {
    if (!proposal || pending) {
      return;
    }
    setPending('confirm');
    setError('');
    try {
      await expenseChatService.confirm(proposal.proposalId);
      setProposal(undefined);
      setEntries(previous => [...previous, { speaker: 'assistant', text: 'Despesa registrada.' }]);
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
        setError('Essa prévia expirou ou mudou. Envie a despesa novamente.');
      } else {
        setError('Não consegui verificar a confirmação. Tente confirmar novamente.');
      }
    } finally {
      setPending(undefined);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = message.trim();
    if (text) {
      void prepare({ label: text, message: text, draft: clarification?.draft });
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Trigger asChild>
        <Button type='button' className='h-10 px-3 sm:px-4'>Registrar via chat</Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className='fixed inset-0 z-50 bg-black/60' />
        <Dialog.Content className='fixed left-1/2 top-1/2 z-50 flex max-h-[90dvh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col gap-4 rounded-3xl bg-white p-5 shadow-xl sm:p-6'>
          <div className='flex items-center justify-between gap-4'>
            <Dialog.Title className='text-lg font-bold text-gray-900'>Registrar despesa</Dialog.Title>
            <Dialog.Close aria-label='Fechar chat' className='rounded-lg p-2 text-gray-700 hover:bg-gray-100' disabled={!!pending}>
              <Cross2Icon />
            </Dialog.Close>
          </div>
          <Dialog.Description className='sr-only'>Descreva a despesa, confira a prévia e confirme o lançamento.</Dialog.Description>

          <div ref={conversation} role='log' aria-label='Conversa sobre despesas' className='min-h-24 space-y-2 overflow-y-auto'>
            {!entries.length && <p className='rounded-2xl bg-gray-50 p-3 text-sm text-gray-700'>Exemplo: Gastei R$ 45,90 no almoço ontem.</p>}
            {entries.map((entry, index) => (
              <p key={index} className={`w-fit max-w-full break-words rounded-2xl px-3 py-2 text-sm ${entry.speaker === 'user' ? 'ml-auto bg-teal-900 text-white' : 'bg-gray-100 text-gray-800'}`}>
                {entry.text}
              </p>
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
            {proposal && <ProposalPreview proposal={proposal} />}
          </div>

          {pending && <p role='status' className='text-sm text-gray-700'>{pending === 'message' ? 'Interpretando mensagem…' : 'Confirmando despesa…'}</p>}
          {error && <p role='alert' className='text-sm text-red-700'>{error}</p>}

          {proposal ? (
            <div className='flex flex-wrap justify-end gap-2'>
              <Button type='button' variant='ghost' disabled={!!pending} onClick={() => {
                setProposal(undefined);
                setClarification(undefined);
                setMessage('');
                setError('');
                setEntries(previous => [...previous, { speaker: 'assistant', text: 'Registro cancelado.' }]);
              }}>Cancelar</Button>
              <Button type='button' aria-label='Confirmar' isPending={pending === 'confirm'} onClick={() => void confirm()}>Confirmar</Button>
            </div>
          ) : (
            <form onSubmit={submit} className='flex gap-2'>
              <input aria-label='Descreva a despesa' placeholder='Descreva a despesa' value={message} maxLength={1000}
                disabled={!!pending} onChange={event => setMessage(event.target.value)}
                className='min-w-0 flex-1 rounded-2xl border border-gray-300 px-3 text-sm focus:border-teal-700 focus:outline-none' />
              <Button type='submit' aria-label='Enviar' isPending={pending === 'message'} disabled={!message.trim() || !!pending} className='px-4'>Enviar</Button>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
