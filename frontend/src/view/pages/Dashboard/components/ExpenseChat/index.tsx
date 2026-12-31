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
  ActionProposal,
  ActionSelection,
  ChatReply,
  ChatRow,
  Clarification,
  DashboardChatReply,
  ExpenseDraft,
  ExpenseProposal,
  ExpenseSelection,
  QueuedChatStep,
  StepProgress,
} from '@/app/services/expenseChatService';
import { routes } from '@/router/routes';
import { Button } from '@/view/components/Button';
import { NewAccountForm } from '../../modals/NewAccountModal/NewAccountForm';
import { useDashboard } from '../DashboardContext/useDashboardContext';
import { ExpenseDetailsForm } from './ExpenseDetailsForm';

type Entry = { speaker: 'user' | 'assistant'; text: string; rows?: ChatRow[] };
type Proposal = ExpenseProposal | ActionProposal;
type QueueState = {
  stepProgress: StepProgress;
  remainingSteps: QueuedChatStep[];
};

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
const RECORDING_LIMIT_MS = 30_000;
const MAX_MESSAGE_LENGTH = 1_000;
const AUDIO_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
] as const;

function pickSupportedAudioMime(): string | undefined {
  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== 'function' ||
    typeof MediaRecorder === 'undefined'
  ) {
    return undefined;
  }
  if (typeof MediaRecorder.isTypeSupported !== 'function') {
    return 'audio/webm';
  }
  return AUDIO_MIME_CANDIDATES.find(candidate => MediaRecorder.isTypeSupported(candidate));
}

function MicrophoneIcon() {
  return (
    <svg aria-hidden='true' viewBox='0 0 24 24' width='18' height='18' fill='none' stroke='currentColor' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round'>
      <rect x='9' y='2' width='6' height='11' rx='3' />
      <path d='M5 10a7 7 0 0 0 14 0' />
      <line x1='12' y1='17' x2='12' y2='22' />
      <line x1='8' y1='22' x2='16' y2='22' />
    </svg>
  );
}

const COLOR_NAMES: Record<string, string> = {
  '#868E96': 'Gray', '#808080': 'Gray',
  '#FA5252': 'Red', '#FF0000': 'Red',
  '#E64980': 'Pink', '#FFC0CB': 'Pink',
  '#BE4BDB': 'Purple', '#7950F2': 'Purple', '#800080': 'Purple',
  '#4C6EF5': 'Blue', '#228BE6': 'Blue', '#0000FF': 'Blue',
  '#15AABF': 'Cyan', '#00FFFF': 'Cyan',
  '#12B886': 'Teal', '#008080': 'Teal',
  '#40C057': 'Green', '#00FF00': 'Green', '#008000': 'Green',
  '#82C91E': 'Lime',
  '#FAB005': 'Yellow', '#FFFF00': 'Yellow',
  '#FD7E14': 'Orange', '#FFA500': 'Orange',
  '#212529': 'Black', '#000000': 'Black',
  '#FFFFFF': 'White',
};

function ColorBadge({ hex }: { hex: string }) {
  const normalized = hex.trim().toUpperCase();
  const label = COLOR_NAMES[normalized] ?? 'Custom color';
  return (
    <span className='inline-flex items-center gap-1.5'>
      <span aria-hidden='true' className='inline-block h-3.5 w-3.5 shrink-0 rounded-full border border-black/15'
        style={{ backgroundColor: normalized }} />
      <span>{label}</span>
    </span>
  );
}

function proposalFields(proposal: Proposal): Required<ChatRow>[] {
  return proposal.kind === 'action_proposal' ? proposal.fields : [
    { label: 'Expense', detail: proposal.preview.name },
    { label: 'Amount', detail: formatBrl.format(proposal.preview.amountCents / 100) },
    { label: 'Date', detail: formatDate(new Date(`${proposal.preview.date}T12:00:00Z`), 'UTC') },
    { label: 'Account', detail: proposal.preview.account },
    { label: 'Category', detail: proposal.preview.category ?? 'Uncategorized' },
  ];
}

function readableFieldDetail(field: ChatRow): string {
  if (field.label === 'Color' && field.detail && /^#[0-9a-f]{6}$/i.test(field.detail)) {
    return COLOR_NAMES[field.detail.trim().toUpperCase()] ?? 'Custom color';
  }
  return field.detail ?? '';
}

function ProposalPreview({ proposal }: { proposal: Proposal }) {
  const fields = proposalFields(proposal);
  return (
    <dl className='grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 break-words rounded-2xl bg-teal-50 dark:bg-teal-950/60 dark:border dark:border-teal-900/60 p-4 text-sm text-gray-800 dark:text-gray-100'>
      {fields.map(field => (
        <div key={field.label} className='contents'>
          <dt>{field.label}</dt>
          <dd>{field.label === 'Color' && /^#[0-9a-f]{6}$/i.test(field.detail) ? <ColorBadge hex={field.detail} /> : field.detail}</dd>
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
  const [queueState, setQueueState] = useState<QueueState>();
  const [pendingAccountStep, setPendingAccountStep] = useState<QueuedChatStep>();
  const [pending, setPending] = useState<'message' | 'confirm'>();
  const [dictation, setDictation] = useState<'idle' | 'requesting' | 'recording' | 'transcribing'>('idle');
  const [remainingSeconds, setRemainingSeconds] = useState(30);
  const [error, setError] = useState('');
  const conversation = useRef<HTMLDivElement>(null);
  const composerInputRef = useRef<HTMLInputElement>(null);
  const messageRef = useRef(message);
  messageRef.current = message;
  const attemptRef = useRef(0);
  const canceledAttemptRef = useRef<number>();
  const streamRef = useRef<MediaStream>();
  const recorderRef = useRef<MediaRecorder>();
  const abortRef = useRef<AbortController>();
  const stopTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const tickTimerRef = useRef<ReturnType<typeof setInterval>>();
  const queryClient = useQueryClient();
  const { signOut } = useAuth();
  const navigate = useNavigate();
  const { setAmountsVisible, setIsFiltersModalOpen } = useDashboard();
  const clarification = followUp?.kind === 'clarification' ? followUp : undefined;
  const selection = followUp?.kind === 'expense_selection' ? followUp : undefined;
  const deleting = proposal?.action.startsWith('DELETE_');
  const dictating = dictation !== 'idle';

  function clearDictationTimers() {
    if (stopTimerRef.current) {
      clearTimeout(stopTimerRef.current);
      stopTimerRef.current = undefined;
    }
    if (tickTimerRef.current) {
      clearInterval(tickTimerRef.current);
      tickTimerRef.current = undefined;
    }
  }

  function stopStreamTracks(stream?: MediaStream) {
    stream?.getTracks().forEach(track => track.stop());
    if (stream === streamRef.current) {
      streamRef.current = undefined;
    }
  }

  function abandonDictation() {
    const activeAttempt = attemptRef.current;
    attemptRef.current += 1;
    canceledAttemptRef.current = activeAttempt;
    clearDictationTimers();
    const activeRecorder = recorderRef.current;
    recorderRef.current = undefined;
    if (activeRecorder && activeRecorder.state !== 'inactive') {
      try {
        activeRecorder.stop();
      } catch {
        // Ignore recorder state races on teardown
      }
    }
    stopStreamTracks(streamRef.current);
    abortRef.current?.abort();
    abortRef.current = undefined;
    setDictation('idle');
  }

  useEffect(() => {
    if (!open) {
      abandonDictation();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => () => {
    abandonDictation();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function stopDictation() {
    clearDictationTimers();
    const activeRecorder = recorderRef.current;
    if (activeRecorder && activeRecorder.state !== 'inactive') {
      activeRecorder.stop();
    }
  }

  async function startDictation() {
    if (pending || dictation !== 'idle') {
      return;
    }
    const supportedMime = pickSupportedAudioMime();
    if (!supportedMime) {
      setError('Audio recording format is not supported in this browser. Type your request instead.');
      composerInputRef.current?.focus();
      return;
    }

    const currentAttempt = attemptRef.current + 1;
    attemptRef.current = currentAttempt;
    setError('');
    setDictation('requesting');

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (attemptRef.current !== currentAttempt) {
        return;
      }
      setDictation('idle');
      const name = err instanceof DOMException ? err.name : (err as { name?: string })?.name;
      setError(
        name === 'NotAllowedError' || name === 'PermissionDeniedError'
          ? 'Microphone permission was denied. Type your request instead.'
          : 'Could not access the microphone. Type your request instead.',
      );
      composerInputRef.current?.focus();
      return;
    }

    if (attemptRef.current !== currentAttempt) {
      stopStreamTracks(stream);
      return;
    }

    streamRef.current = stream;
    const chunks: Blob[] = [];
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, { mimeType: supportedMime });
    } catch {
      stopStreamTracks(stream);
      setDictation('idle');
      setError('Could not record from the microphone. Type your request instead.');
      composerInputRef.current?.focus();
      return;
    }

    recorderRef.current = recorder;
    recorder.ondataavailable = event => {
      if (event.data && event.data.size > 0) {
        chunks.push(event.data);
      }
    };

    recorder.onerror = () => {
      if (attemptRef.current !== currentAttempt) {
        return;
      }
      attemptRef.current += 1;
      canceledAttemptRef.current = currentAttempt;
      clearDictationTimers();
      recorderRef.current = undefined;
      stopStreamTracks(stream);
      setDictation('idle');
      setError('Could not record from the microphone. Type your request instead.');
      composerInputRef.current?.focus();
    };

    recorder.onstop = () => {
      clearDictationTimers();
      recorderRef.current = undefined;
      stopStreamTracks(stream);

      if (attemptRef.current !== currentAttempt || canceledAttemptRef.current === currentAttempt) {
        return;
      }

      const clip = new Blob(chunks, { type: recorder.mimeType || supportedMime });
      const controller = new AbortController();
      abortRef.current = controller;
      setDictation('transcribing');

      void expenseChatService.transcribe(clip, controller.signal).then(
        ({ text }) => {
          if (attemptRef.current !== currentAttempt) {
            return;
          }
          abortRef.current = undefined;
          const clean = text.trim();
          const prior = messageRef.current;
          const separator = prior.length > 0 && !/\s$/.test(prior) ? ' ' : '';
          const combined = prior + separator + clean;
          if (combined.length > MAX_MESSAGE_LENGTH) {
            setDictation('idle');
            setError('Transcript exceeds the 1,000-character limit. Shorten your message or type instead.');
            composerInputRef.current?.focus();
            return;
          }
          messageRef.current = combined;
          setMessage(combined);
          setError('');
          setDictation('idle');
          composerInputRef.current?.focus();
        },
        failure => {
          if (attemptRef.current !== currentAttempt) {
            return;
          }
          abortRef.current = undefined;
          setDictation('idle');
          const status = isAxiosError(failure) ? failure.response?.status : undefined;
          if (status === 401) {
            signOut();
            return;
          }
          setError(
            status === 429
              ? 'Dictation limit reached. Try again shortly or type your request.'
              : status === 400
                ? 'No clear speech was detected. Try again or type your request.'
                : 'Could not transcribe audio. Try again or type your request.',
          );
          composerInputRef.current?.focus();
        },
      );
    };

    try {
      setRemainingSeconds(30);
      setDictation('recording');
      recorder.start();
      tickTimerRef.current = setInterval(() => {
        setRemainingSeconds(previous => (previous > 1 ? previous - 1 : 0));
      }, 1_000);
      stopTimerRef.current = setTimeout(() => {
        stopDictation();
      }, RECORDING_LIMIT_MS);
    } catch {
      clearDictationTimers();
      recorderRef.current = undefined;
      stopStreamTracks(stream);
      setDictation('idle');
      setError('Could not record from the microphone. Type your request instead.');
      composerInputRef.current?.focus();
    }
  }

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

  function applyNonAuthToggle(action: DashboardChatReply['action']) {
    if (action === 'show_amounts' || action === 'hide_amounts') {
      setAmountsVisible(action === 'show_amounts');
    } else if (action === 'open_filters') {
      setIsFiltersModalOpen(true);
    }
  }

  function isAutoAdvancingStep(reply: ChatReply): boolean {
    if (reply.kind === 'result') return true;
    if (reply.kind === 'ui_action') {
      return reply.action === 'show_amounts' || reply.action === 'hide_amounts' || reply.action === 'open_filters';
    }
    return false;
  }

  async function consumeReplyChain(initialReply: ChatReply, initialUserLabel?: string, isEditingReply = false) {
    let reply = initialReply;
    let userLabel = initialUserLabel;
    let editingFlag = isEditingReply;

    for (;;) {
      const replyText = reply.kind === 'proposal'
        ? (reply.action === 'DELETE_EXPENSE' ? 'Review the expense to delete.' :
          editingFlag ? 'Review the updated expense before confirming.' : 'Review the expense before confirming.')
        : reply.message;
      editingFlag = false;

      const inMultiQueue = Boolean(reply.stepProgress && reply.stepProgress.total > 1);
      const autoAdvance = inMultiQueue && isAutoAdvancingStep(reply);

      if (autoAdvance && reply.kind === 'ui_action') {
        applyNonAuthToggle(reply.action);
      }

      const addedEntries: Entry[] = [
        ...(userLabel ? [{ speaker: 'user' as const, text: userLabel }] : []),
        { speaker: 'assistant', text: replyText, rows: reply.kind === 'result' ? reply.rows : undefined },
      ];
      userLabel = undefined;
      setEntries(previous => [...previous, ...addedEntries]);

      if (autoAdvance && reply.remainingSteps && reply.remainingSteps.length > 0 && reply.stepProgress) {
        const [nextQueued, ...restQueued] = reply.remainingSteps;
        reply = await expenseChatService.prepare({
          queuedStep: nextQueued,
          remainingSteps: restQueued,
          stepProgress: {
            current: reply.stepProgress.current + 1,
            total: reply.stepProgress.total,
          },
        });
        continue;
      }

      setEditing(false);
      setMessage('');
      setFollowUp(
        !autoAdvance &&
          (reply.kind === 'clarification' ||
            reply.kind === 'expense_selection' ||
            reply.kind === 'action_options' ||
            reply.kind === 'ui_action')
          ? reply
          : undefined,
      );
      setProposal(reply.kind === 'proposal' || reply.kind === 'action_proposal' ? reply : undefined);
      setPendingAccountStep(reply.pendingAccountStep);
      if (inMultiQueue && !autoAdvance && reply.stepProgress) {
        setQueueState({
          stepProgress: reply.stepProgress,
          remainingSteps: reply.remainingSteps ?? [],
        });
      } else {
        setQueueState(undefined);
      }
      break;
    }
  }

  async function prepare(input: { label?: string; message?: string; draft?: ExpenseDraft; deleteExpenseId?: string }) {
    if (pending || (proposal && !editing && !(proposal.action === 'CREATE_EXPENSE' && input.message))) {
      return;
    }

    setPending('message');
    setError('');
    try {
      const activeQueue = queueState;
      const completingQueuedAccount = Boolean(pendingAccountStep && input.message);
      const reply = await expenseChatService.prepare({
        correction: proposal?.action === 'CREATE_EXPENSE' && Boolean(input.message) ? true : undefined,
        message: input.message,
        draft: completingQueuedAccount ? undefined : input.draft,
        missingField: completingQueuedAccount || input.deleteExpenseId ? undefined : clarification?.field,
        deleteExpenseId: input.deleteExpenseId,
        ...(completingQueuedAccount ? { queuedStep: pendingAccountStep } : {}),
        ...(activeQueue
          ? {
              stepProgress: activeQueue.stepProgress,
              remainingSteps: activeQueue.remainingSteps,
            }
          : {}),
      });
      await consumeReplyChain(reply, input.label, editing);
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
    const activeProposal = proposal;
    const activeQueue = queueState;
    setPending('confirm');
    setError('');
    try {
      await expenseChatService.confirm(activeProposal.proposalId);
      setProposal(undefined);
      setEntries(previous => [...previous, {
        speaker: 'assistant',
        text: confirmation[activeProposal.action].done,
        rows: proposalFields(activeProposal),
      }]);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.TRANSACTIONS }),
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.BANK_ACCOUNTS }),
      ]);

      if (activeQueue && activeQueue.remainingSteps.length > 0) {
        const [nextQueued, ...restQueued] = activeQueue.remainingSteps;
        const nextProgress: StepProgress = {
          current: activeQueue.stepProgress.current + 1,
          total: activeQueue.stepProgress.total,
        };
        setPending('message');
        try {
          const nextReply = await expenseChatService.prepare({
            queuedStep: nextQueued,
            remainingSteps: restQueued,
            stepProgress: nextProgress,
          });
          await consumeReplyChain(nextReply);
        } catch (nextFailure) {
          setQueueState(undefined);
          const nextStatus = isAxiosError(nextFailure) ? nextFailure.response?.status : undefined;
          if (nextStatus === 401) {
            signOut();
          } else {
            setError(nextStatus === 429
              ? 'Message limit reached. Try again shortly.'
              : 'Could not prepare the expense. Try again.');
          }
        }
      } else {
        setQueueState(undefined);
      }
    } catch (failure) {
      const status = isAxiosError(failure) ? failure.response?.status : undefined;
      if (status === 401) {
        signOut();
      } else if (status === 404 || status === 409) {
        setProposal(undefined);
        setQueueState(undefined);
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
        void Promise.resolve(signOut()).then(() => {
          if (action !== 'sign_out') {
            navigate(action === 'register' ? routes.register : routes.login, { replace: true });
          }
        });
        break;
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (dictating) {
      return;
    }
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

  const countdown = `0:${String(remainingSeconds).padStart(2, '0')}`;

  const composer = (
    <form onSubmit={submit} className='flex flex-wrap items-center gap-2'>
      <input ref={composerInputRef} aria-label='Describe your request'
        placeholder={proposal ? 'Describe a correction' : 'Describe your request'} value={message} maxLength={MAX_MESSAGE_LENGTH}
        disabled={!!pending || dictating} onChange={event => setMessage(event.target.value)}
        className='h-12 min-w-0 flex-1 rounded-2xl border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 px-3 text-sm focus:border-teal-700 dark:focus:border-teal-500 focus:outline-none disabled:bg-gray-50 dark:disabled:bg-gray-900' />
      {dictation === 'recording' ? (
        <>
          <Button type='button' onClick={stopDictation} className='px-4'>Stop</Button>
          <Button type='button' variant='ghost' onClick={abandonDictation} className='px-3'>Cancel</Button>
        </>
      ) : (
        <>
          <Button type='button' variant='ghost' aria-label='Start dictation'
            disabled={!!pending || dictating} onClick={() => void startDictation()} className='px-3'>
            <MicrophoneIcon />
          </Button>
          {dictating && (
            <Button type='button' variant='ghost' onClick={abandonDictation} className='px-3'>Cancel</Button>
          )}
        </>
      )}
      <Button type='submit' aria-label='Send' isPending={pending === 'message'}
        disabled={!message.trim() || !!pending || dictating} className='px-4'>Send</Button>
    </form>
  );

  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className='fixed inset-0 z-50 bg-black/60' />
        <Dialog.Content onCloseAutoFocus={event => {
          event.preventDefault();
          returnFocusRef.current?.focus();
        }} className='fixed left-1/2 top-1/2 z-50 flex max-h-[90dvh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col gap-4 rounded-3xl bg-white dark:bg-gray-900 dark:border dark:border-gray-800 p-5 shadow-xl sm:p-6'>
          <div className='flex items-center justify-between gap-4'>
            <Dialog.Title className='text-lg font-bold text-gray-900 dark:text-gray-100'>Fincheck chat</Dialog.Title>
            <Dialog.Close aria-label='Close chat' className='rounded-lg p-2 text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800' disabled={!!pending || creatingAccount}>
              <Cross2Icon />
            </Dialog.Close>
          </div>
          <Dialog.Description className='sr-only'>View or manage accounts and transactions. Review any changes before confirming.</Dialog.Description>

          <div ref={conversation} role='log' aria-label='Expense conversation' hidden={editing} className='min-h-24 space-y-2 overflow-y-auto'>
            {!entries.length && <p className='rounded-2xl bg-gray-50 dark:bg-gray-800 p-3 text-sm text-gray-700 dark:text-gray-300'>
              Try “I spent R$ 45,90 on lunch yesterday” or “How much did I spend last month?”
            </p>}
            {entries.map((entry, index) => (
              <div key={index} className={`w-fit max-w-full break-words rounded-2xl px-3 py-2 text-sm ${entry.speaker === 'user' ? 'ml-auto bg-teal-900 text-white' : 'bg-gray-100 dark:bg-gray-800 text-gray-800 dark:text-gray-100'}`}>
                <p>{entry.text}</p>
                {!!entry.rows?.length && (
                  <ul className='mt-2 divide-y divide-gray-200 dark:divide-gray-700'>
                    {entry.rows.map((row, rowIndex) => (
                      <li key={rowIndex} className='py-1'>
                        <p className='font-medium'>{row.label}</p>
                        {row.detail && (
                          <p className='text-xs'>
                            {row.label === 'Color' && /^#[0-9a-f]{6}$/i.test(row.detail)
                              ? <ColorBadge hex={row.detail} />
                              : row.detail}
                          </p>
                        )}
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
                      <span className='text-xs text-gray-700 dark:text-gray-400'>{formatDate(new Date(`${option.date}T12:00:00Z`), 'UTC')} · {option.account}</span>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {followUp?.kind === 'action_options' && (
              <div className='space-y-2'>
                <ul className='space-y-2'>
                  {followUp.options.map(option => (
                    <li key={option.proposalId}>
                      <Button type='button' variant='ghost' className='h-auto w-full justify-start px-4 py-2 text-left text-sm'
                        disabled={!!pending} onClick={() => {
                          const choiceLabel = option.fields.map(readableFieldDetail).join(' · ');
                          setFollowUp(undefined);
                          setPendingAccountStep(undefined);
                          setProposal(option);
                          setEntries(previous => [
                            ...previous,
                            { speaker: 'user', text: choiceLabel },
                            { speaker: 'assistant', text: option.message },
                          ]);
                        }}>
                        <span className='flex flex-wrap items-center gap-x-1.5 gap-y-0.5'>
                          {option.fields.map((field, index) => (
                            <span key={field.label} className='inline-flex items-center gap-1.5'>
                              {index > 0 && <span aria-hidden='true'>·</span>}
                              {field.label === 'Color' && /^#[0-9a-f]{6}$/i.test(field.detail)
                                ? <ColorBadge hex={field.detail} />
                                : field.detail}
                            </span>
                          ))}
                        </span>
                      </Button>
                    </li>
                  ))}
                </ul>
                <Button type='button' variant='ghost' className='h-9 px-4 text-sm' disabled={!!pending} onClick={() => {
                  const wasQueued = Boolean(queueState);
                  setFollowUp(undefined);
                  setProposal(undefined);
                  setQueueState(undefined);
                  setPendingAccountStep(undefined);
                  setMessage('');
                  setError('');
                  setEntries(previous => [
                    ...previous,
                    { speaker: 'assistant', text: wasQueued ? 'Canceled remaining actions.' : 'Canceled.' },
                  ]);
                }}>Cancel</Button>
              </div>
            )}
            {followUp?.kind === 'ui_action' && (
              <Button type='button' variant='ghost' className='h-auto py-2 text-sm' disabled={!!pending}
                onClick={() => runDashboardAction(followUp.action)}>
                {followUp.message}
              </Button>
            )}
            {queueState && (
              <p className='w-fit rounded-xl bg-teal-50 dark:bg-teal-950/60 px-3 py-1 text-xs font-semibold text-teal-900 dark:text-teal-300'>
                Step {queueState.stepProgress.current} of {queueState.stepProgress.total}
              </p>
            )}
            {proposal && <ProposalPreview proposal={proposal} />}
          </div>

          {pending && <p role='status' className='text-sm text-gray-700 dark:text-gray-300'>{pending === 'message' ? 'Preparing response…' : 'Confirming change…'}</p>}
          {!pending && dictation === 'recording' && <p role='status' className='text-sm text-teal-900 dark:text-teal-400'>Recording… {countdown}</p>}
          {!pending && dictation === 'transcribing' && <p role='status' className='text-sm text-gray-700 dark:text-gray-300'>Transcribing…</p>}
          {error && <p role='alert' className='text-sm text-red-700 dark:text-red-400'>{error}</p>}

          {creatingAccount && clarification ? (
            <div className='min-h-0 overflow-y-auto border-t border-gray-200 dark:border-gray-800 p-1 pt-4'>
              <h3 className='mb-3 text-base font-semibold text-gray-900 dark:text-gray-100'>New account</h3>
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
            {!dictating && (
              <div className='flex flex-wrap justify-end gap-2'>
                <Button type='button' variant='ghost' disabled={!!pending} onClick={() => {
                  const wasQueued = Boolean(queueState);
                  setProposal(undefined);
                  setFollowUp(undefined);
                  setQueueState(undefined);
                  setPendingAccountStep(undefined);
                  setMessage('');
                  setError('');
                  setEntries(previous => [...previous, { speaker: 'assistant', text: wasQueued
                    ? 'Canceled remaining actions.'
                    : deleting ? 'Deletion canceled.'
                    : proposal.action === 'CREATE_EXPENSE' ? 'Expense canceled.' : 'Change canceled.' }]);
                }}>Cancel</Button>
                {proposal.action === 'CREATE_EXPENSE' && <Button type='button' variant='ghost' disabled={!!pending} onClick={() => {
                  setError('');
                  setEditing(true);
                }}>Edit details</Button>}
                <Button type='button' aria-label={confirmation[proposal.action].label} variant={deleting ? 'danger' : undefined}
                  isPending={pending === 'confirm'} onClick={() => void confirm()}>{confirmation[proposal.action].label}</Button>
              </div>
            )}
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
