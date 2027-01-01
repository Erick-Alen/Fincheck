import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, RefObject } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Cross2Icon } from '@radix-ui/react-icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { isAxiosError } from 'axios';
import { formatDate } from '@/app/utils/formatDate';
import { QUERY_KEYS } from '@/app/config/constants';
import { useAuth } from '@/app/hooks/useAuth';
import {
  CopilotStreamHttpError,
  CopilotStreamProtocolError,
} from '@/app/services/copilotStream';
import { expenseChatService } from '@/app/services/expenseChatService';
import type {
  ActionProposal,
  ActionSelection,
  ChatReply,
  ChatRow,
  ChatTurn,
  Clarification,
  CopilotInsightCard,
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
import {
  formatAssistantSummary,
  formatCopilotMoney,
  formatUserSummary,
  insightCardKey,
  mergeInsightCards,
} from './copilotHelpers';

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

function InsightCards({
  cards,
  valuesVisible,
}: {
  cards: CopilotInsightCard[];
  valuesVisible: boolean;
}) {
  if (!cards.length) return null;
  return (
    <section aria-label='Proactive spending insights' className='space-y-2'>
      {cards.map(card => (
        <div
          key={insightCardKey(card)}
          className='rounded-2xl border border-teal-200/80 dark:border-teal-900/70 bg-teal-50/70 dark:bg-teal-950/40 px-3 py-2 text-xs text-gray-800 dark:text-gray-100'
        >
          {card.kind === 'budget' && (
            <p>
              <span className='font-semibold'>
                {card.status === 'exceeded' ? 'Budget exceeded' : 'Budget warning'} ({card.month}):
              </span>{' '}
              {card.categoryName} at {card.utilizationPercent}% (
              {formatCopilotMoney(card.spent, valuesVisible)} of{' '}
              {formatCopilotMoney(card.monthlyLimit, valuesVisible)})
            </p>
          )}
          {card.kind === 'spike' && (
            <p>
              <span className='font-semibold'>
                Spending up {card.increasePercent}% ({card.month} vs {card.previousMonth}):
              </span>{' '}
              {formatCopilotMoney(card.currentOutcome, valuesVisible)} vs{' '}
              {formatCopilotMoney(card.previousOutcome, valuesVisible)}
            </p>
          )}
          {card.kind === 'unbudgeted' && (
            <p>
              <span className='font-semibold'>Top unbudgeted category ({card.month}):</span>{' '}
              {card.categoryName} · {formatCopilotMoney(card.total, valuesVisible)}
            </p>
          )}
        </div>
      ))}
    </section>
  );
}

function extractErrorStatus(failure: unknown): { status?: number; code?: string } {
  if (failure instanceof CopilotStreamHttpError) {
    return { status: failure.status, code: failure.code };
  }
  if (failure instanceof CopilotStreamProtocolError) {
    return { code: failure.code };
  }
  if (isAxiosError(failure)) {
    const data = failure.response?.data as { code?: string } | undefined;
    return { status: failure.response?.status, code: data?.code };
  }
  return {};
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
  const [historyTurns, setHistoryTurns] = useState<ChatTurn[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [revision, setRevision] = useState<number>(0);
  const [showHistory, setShowHistory] = useState(false);
  const [historyPage, setHistoryPage] = useState(1);
  const [confirmClearId, setConfirmClearId] = useState<string | null>(null);
  const [clearingSession, setClearingSession] = useState(false);
  const [loadingSession, setLoadingSession] = useState(false);
  const [streamDelta, setStreamDelta] = useState<string>('');
  const [streamInsights, setStreamInsights] = useState<CopilotInsightCard[]>([]);
  const [streamInsightsUpdatedAt, setStreamInsightsUpdatedAt] = useState<number>(0);
  const [followUp, setFollowUp] = useState<Clarification | ExpenseSelection | ActionSelection | DashboardChatReply>();
  const [proposal, setProposal] = useState<Proposal>();
  const [queueState, setQueueState] = useState<QueueState>();
  const [pendingAccountStep, setPendingAccountStep] = useState<QueuedChatStep>();
  const [pending, setPending] = useState<'message' | 'confirm' | 'cancel'>();
  const [dictation, setDictation] = useState<'idle' | 'requesting' | 'recording' | 'transcribing'>('idle');
  const [remainingSeconds, setRemainingSeconds] = useState(30);
  const [error, setError] = useState('');

  const conversation = useRef<HTMLDivElement>(null);
  const composerInputRef = useRef<HTMLInputElement>(null);
  const messageRef = useRef(message);
  messageRef.current = message;
  const sessionRef = useRef<{ id: string | null; revision: number }>({ id: null, revision: 0 });
  sessionRef.current = { id: sessionId, revision };
  const streamAbortRef = useRef<AbortController>();
  const streamSeqRef = useRef(0);
  const attemptRef = useRef(0);
  const canceledAttemptRef = useRef<number>();
  const streamRef = useRef<MediaStream>();
  const recorderRef = useRef<MediaRecorder>();
  const abortRef = useRef<AbortController>();
  const stopTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const tickTimerRef = useRef<ReturnType<typeof setInterval>>();

  const queryClient = useQueryClient();
  const { signOut, user } = useAuth();
  const navigate = useNavigate();
  const { setAmountsVisible, setIsFiltersModalOpen, valuesVisible } = useDashboard();

  const ownerKey = user?.email ?? '';
  const isPendingDeletion = Boolean(user?.deletedAt);
  const timeZone = useMemo(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    [],
  );

  const clarification = followUp?.kind === 'clarification' ? followUp : undefined;
  const selection = followUp?.kind === 'expense_selection' ? followUp : undefined;
  const deleting = proposal?.action.startsWith('DELETE_');
  const dictating = dictation !== 'idle';

  const insightsQuery = useQuery({
    queryKey: [...QUERY_KEYS.COPILOT_INSIGHTS, ownerKey, timeZone],
    queryFn: () => expenseChatService.getInsights(timeZone),
    enabled: open && Boolean(ownerKey),
    retry: false,
  });

  const sessionsQuery = useQuery({
    queryKey: [...QUERY_KEYS.COPILOT_SESSIONS, ownerKey, historyPage],
    queryFn: () => expenseChatService.listSessions(historyPage, 20),
    enabled: open && Boolean(ownerKey),
    retry: false,
  });

  const visibleInsights = useMemo(() => {
    const queryItems = insightsQuery.data?.items ?? [];
    if (insightsQuery.dataUpdatedAt > streamInsightsUpdatedAt) {
      return mergeInsightCards([], queryItems);
    }
    return mergeInsightCards(queryItems, streamInsights);
  }, [insightsQuery.data?.items, insightsQuery.dataUpdatedAt, streamInsights, streamInsightsUpdatedAt]);

  const abortActiveStream = useCallback(() => {
    streamSeqRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = undefined;
    setStreamDelta('');
  }, []);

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

  const abandonDictation = useCallback(() => {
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
  }, []);

  const resetConversationState = useCallback(() => {
    abortActiveStream();
    abandonDictation();
    setSessionId(null);
    setRevision(0);
    sessionRef.current = { id: null, revision: 0 };
    setEntries([]);
    setHistoryTurns([]);
    setStreamInsights([]);
    setStreamInsightsUpdatedAt(0);
    setFollowUp(undefined);
    setProposal(undefined);
    setQueueState(undefined);
    setPendingAccountStep(undefined);
    setEditing(false);
    setCreatingAccount(false);
    setConfirmClearId(null);
    setPending(undefined);
    setMessage('');
    setError('');
  }, [abortActiveStream, abandonDictation]);

  // Reset all owner-scoped local state when identity changes or signs out.
  const prevOwnerRef = useRef(ownerKey);
  useEffect(() => {
    if (prevOwnerRef.current !== ownerKey) {
      prevOwnerRef.current = ownerKey;
      resetConversationState();
      setShowHistory(false);
      setHistoryPage(1);
    }
  }, [ownerKey, resetConversationState]);

  useEffect(() => {
    if (!open) {
      abortActiveStream();
      abandonDictation();
      setPending(undefined);
    }
  }, [open, abortActiveStream, abandonDictation]);

  useEffect(() => () => {
    abortActiveStream();
    abandonDictation();
  }, [abortActiveStream, abandonDictation]);

  function stopDictation() {
    clearDictationTimers();
    const activeRecorder = recorderRef.current;
    if (activeRecorder && activeRecorder.state !== 'inactive') {
      activeRecorder.stop();
    }
  }

  async function startDictation() {
    if (pending || dictation !== 'idle' || isPendingDeletion) {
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
  }, [entries, historyTurns, followUp, proposal, pending, editing, streamDelta]);

  function changeOpen(next: boolean) {
    if (creatingAccount) {
      return;
    }
    if (!next && pending === 'message') {
      abortActiveStream();
      setPending(undefined);
    }
    if (!next && pending === 'confirm') {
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

  async function reloadSessionDetail(targetSessionId: string) {
    abortActiveStream();
    setLoadingSession(true);
    setError('');
    try {
      const detail = await expenseChatService.getSession(targetSessionId, 1, 20);
      setSessionId(detail.id);
      setRevision(detail.revision);
      sessionRef.current = { id: detail.id, revision: detail.revision };
      setHistoryTurns(detail.turns);
      setEntries([]);
      setStreamInsights([]);
      setStreamInsightsUpdatedAt(0);
      setFollowUp(undefined);
      setProposal(undefined);
      setQueueState(undefined);
      setPendingAccountStep(undefined);
      setEditing(false);
      setShowHistory(false);
    } catch (failure) {
      const { status } = extractErrorStatus(failure);
      if (status === 401) {
        signOut();
      } else {
        setError('Could not load conversation history. Try again.');
      }
    } finally {
      setLoadingSession(false);
    }
  }

  async function handleClearSession(targetId: string) {
    if (clearingSession || isPendingDeletion) return;
    setClearingSession(true);
    setError('');
    try {
      await expenseChatService.deleteSession(targetId);
      setConfirmClearId(null);
      if (sessionRef.current.id === targetId) {
        resetConversationState();
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.COPILOT_SESSIONS }),
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.COPILOT_SESSION_DETAIL }),
      ]);
    } catch (failure) {
      const { status } = extractErrorStatus(failure);
      if (status === 401) {
        signOut();
      } else {
        setError('Could not clear the conversation. Try again.');
      }
    } finally {
      setClearingSession(false);
    }
  }

  async function dispatchSessionPrepare(
    input: Parameters<typeof expenseChatService.prepare>[0],
    seq: number,
    signal: AbortSignal,
  ): Promise<ChatReply> {
    let activeId = sessionRef.current.id;
    let activeRev = sessionRef.current.revision;

    if (!activeId) {
      const created = await expenseChatService.createSession();
      if (streamSeqRef.current !== seq || signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      activeId = created.id;
      activeRev = created.revision;
      setSessionId(activeId);
      setRevision(activeRev);
      sessionRef.current = { id: activeId, revision: activeRev };
    }

    const result = await expenseChatService.prepareInSession(
      {
        ...input,
        sessionId: activeId,
        expectedRevision: activeRev,
      },
      {
        onDelta: text => {
          if (streamSeqRef.current === seq && !signal.aborted) {
            setStreamDelta(text);
          }
        },
        onInsight: card => {
          if (streamSeqRef.current === seq && !signal.aborted) {
            setStreamInsights(prev => mergeInsightCards(prev, [card]));
            setStreamInsightsUpdatedAt(Date.now());
          }
        },
      },
      signal,
    );

    if (streamSeqRef.current !== seq || signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    setSessionId(result.sessionId);
    setRevision(result.revision);
    sessionRef.current = { id: result.sessionId, revision: result.revision };
    setStreamDelta('');
    void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.COPILOT_SESSIONS });
    return result.reply;
  }

  async function consumeReplyChain(
    initialReply: ChatReply,
    seq: number,
    signal: AbortSignal,
    initialUserLabel?: string,
    isEditingReply = false,
  ) {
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
        reply = await dispatchSessionPrepare(
          {
            queuedStep: nextQueued,
            remainingSteps: restQueued,
            stepProgress: {
              current: reply.stepProgress.current + 1,
              total: reply.stepProgress.total,
            },
          },
          seq,
          signal,
        );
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
    if (isPendingDeletion || pending || (proposal && !editing && !(proposal.action === 'CREATE_EXPENSE' && input.message))) {
      return;
    }

    const seq = streamSeqRef.current + 1;
    streamSeqRef.current = seq;
    const controller = new AbortController();
    streamAbortRef.current = controller;

    setPending('message');
    setStreamDelta('');
    setError('');
    try {
      const activeQueue = queueState;
      const completingQueuedAccount = Boolean(pendingAccountStep && input.message);
      const reply = await dispatchSessionPrepare(
        {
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
        },
        seq,
        controller.signal,
      );
      await consumeReplyChain(reply, seq, controller.signal, input.label, editing);
    } catch (failure) {
      if (streamSeqRef.current !== seq) {
        return;
      }
      setStreamDelta('');
      if (failure instanceof DOMException && failure.name === 'AbortError') {
        setError('Response stopped.');
        if (sessionRef.current.id) {
          void reloadSessionDetail(sessionRef.current.id);
        }
        return;
      }
      const { status, code } = extractErrorStatus(failure);
      if (status === 401) {
        signOut();
      } else if (status === 409 || code === 'STALE_SESSION') {
        setError('Conversation updated elsewhere. Reloaded latest state.');
        if (sessionRef.current.id) {
          void reloadSessionDetail(sessionRef.current.id);
        }
      } else if (status === 429 || code === 'RATE_LIMITED') {
        setError('Message limit reached. Try again shortly.');
      } else if (failure instanceof CopilotStreamProtocolError) {
        setError('Connection interrupted. Reloaded latest state.');
        if (sessionRef.current.id) {
          void reloadSessionDetail(sessionRef.current.id);
        }
      } else {
        setError('Could not prepare the expense. Try again.');
      }
    } finally {
      if (streamSeqRef.current === seq) {
        streamAbortRef.current = undefined;
        setPending(undefined);
        setStreamDelta('');
      }
    }
  }

  async function confirm() {
    if (!proposal || pending || editing || isPendingDeletion) {
      return;
    }
    const activeProposal = proposal;
    const activeQueue = queueState;
    setPending('confirm');
    setError('');
    try {
      await expenseChatService.confirm(activeProposal.proposalId);
      setProposal(undefined);
      setStreamInsights([]);
      setStreamInsightsUpdatedAt(0);
      setEntries(previous => [...previous, {
        speaker: 'assistant',
        text: confirmation[activeProposal.action].done,
        rows: proposalFields(activeProposal),
      }]);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.TRANSACTIONS }),
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.BANK_ACCOUNTS }),
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.ANALYTICS }),
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.COPILOT_INSIGHTS }),
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.COPILOT_SESSIONS }),
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.COPILOT_SESSION_DETAIL }),
      ]);

      if (activeQueue && activeQueue.remainingSteps.length > 0) {
        const [nextQueued, ...restQueued] = activeQueue.remainingSteps;
        const nextProgress: StepProgress = {
          current: activeQueue.stepProgress.current + 1,
          total: activeQueue.stepProgress.total,
        };
        const seq = streamSeqRef.current + 1;
        streamSeqRef.current = seq;
        const controller = new AbortController();
        streamAbortRef.current = controller;
        setPending('message');
        try {
          const nextReply = await dispatchSessionPrepare(
            {
              queuedStep: nextQueued,
              remainingSteps: restQueued,
              stepProgress: nextProgress,
            },
            seq,
            controller.signal,
          );
          await consumeReplyChain(nextReply, seq, controller.signal);
        } catch (nextFailure) {
          setQueueState(undefined);
          const { status, code } = extractErrorStatus(nextFailure);
          if (status === 401) {
            signOut();
          } else {
            setError(status === 429 || code === 'RATE_LIMITED'
              ? 'Message limit reached. Try again shortly.'
              : 'Could not prepare the expense. Try again.');
          }
        } finally {
          if (streamSeqRef.current === seq) {
            streamAbortRef.current = undefined;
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

  async function handleCancelProposal() {
    if (!proposal || pending || isPendingDeletion) {
      return;
    }
    const activeProposal = proposal;
    const wasQueued = Boolean(queueState);
    const isDeleting = Boolean(deleting);
    const activeSessionId = sessionRef.current.id;
    const activeRevision = sessionRef.current.revision;

    if (activeSessionId) {
      setPending('cancel');
      setError('');
      try {
        const res = await expenseChatService.cancelSessionPreview(activeSessionId, activeRevision);
        setSessionId(res.sessionId);
        setRevision(res.revision);
        sessionRef.current = { id: res.sessionId, revision: res.revision };
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: QUERY_KEYS.COPILOT_SESSIONS }),
          queryClient.invalidateQueries({ queryKey: QUERY_KEYS.COPILOT_SESSION_DETAIL }),
        ]);
      } catch (failure) {
        const { status, code } = extractErrorStatus(failure);
        if (status === 401) {
          signOut();
          return;
        }
        if (status === 409 || code === 'STALE_SESSION') {
          setError('Conversation updated elsewhere. Reloaded latest state.');
          void reloadSessionDetail(activeSessionId);
          return;
        }
        setError('Could not cancel the preview. Try again.');
        return;
      } finally {
        setPending(undefined);
      }
    }

    setProposal(undefined);
    setFollowUp(undefined);
    setQueueState(undefined);
    setPendingAccountStep(undefined);
    setMessage('');
    setError('');
    setEntries(previous => [...previous, {
      speaker: 'assistant',
      text: wasQueued
        ? 'Canceled remaining actions.'
        : isDeleting
          ? 'Deletion canceled.'
          : activeProposal.action === 'CREATE_EXPENSE'
            ? 'Expense canceled.'
            : 'Change canceled.',
    }]);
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
    if (dictating || isPendingDeletion) {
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

  const composer = !isPendingDeletion && (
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

  const totalSessionPages = sessionsQuery.data
    ? Math.max(1, Math.ceil(sessionsQuery.data.total / sessionsQuery.data.pageSize))
    : 1;

  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className='fixed inset-0 z-50 bg-black/60' />
        <Dialog.Content onCloseAutoFocus={event => {
          event.preventDefault();
          returnFocusRef.current?.focus();
        }} className='fixed left-1/2 top-1/2 z-50 flex max-h-[90dvh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col gap-4 rounded-3xl bg-white dark:bg-gray-900 dark:border dark:border-gray-800 p-5 shadow-xl sm:p-6'>
          <div className='flex items-center justify-between gap-2'>
            <Dialog.Title className='text-lg font-bold text-gray-900 dark:text-gray-100'>Fincheck chat</Dialog.Title>
            <div className='flex items-center gap-1'>
              <Button
                type='button'
                variant='ghost'
                aria-expanded={showHistory}
                className='h-8 px-2.5 text-xs'
                onClick={() => {
                  setConfirmClearId(null);
                  setShowHistory(prev => !prev);
                }}
              >
                History
              </Button>
              <Button
                type='button'
                variant='ghost'
                className='h-8 px-2.5 text-xs'
                onClick={() => {
                  resetConversationState();
                  setShowHistory(false);
                }}
              >
                New chat
              </Button>
              <Dialog.Close aria-label='Close chat' className='rounded-lg p-2 text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800' disabled={pending === 'confirm' || creatingAccount}>
                <Cross2Icon />
              </Dialog.Close>
            </div>
          </div>
          <Dialog.Description className='sr-only'>View or manage accounts and transactions. Review any changes before confirming.</Dialog.Description>

          {isPendingDeletion && (
            <p role='status' className='rounded-2xl bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-900 px-3 py-2 text-xs text-amber-900 dark:text-amber-200'>
              Account scheduled for deletion (read-only mode). You can browse conversation history and insights, but sending messages and making changes are disabled.
            </p>
          )}

          {showHistory ? (
            <div className='min-h-24 space-y-3 overflow-y-auto'>
              {sessionsQuery.isLoading && (
                <p role='status' className='text-sm text-gray-600 dark:text-gray-300'>Loading history…</p>
              )}
              {sessionsQuery.isError && (
                <div className='flex items-center justify-between rounded-2xl bg-red-50 dark:bg-red-950/40 p-3 text-sm text-red-700 dark:text-red-300'>
                  <span>Could not load conversation history.</span>
                  <Button type='button' variant='ghost' className='h-8 px-3 text-xs' onClick={() => void sessionsQuery.refetch()}>
                    Retry
                  </Button>
                </div>
              )}
              {sessionsQuery.isSuccess && sessionsQuery.data.items.length === 0 && (
                <p className='rounded-2xl bg-gray-50 dark:bg-gray-800 p-3 text-sm text-gray-700 dark:text-gray-300'>
                  No saved conversations yet.
                </p>
              )}
              {sessionsQuery.isSuccess && sessionsQuery.data.items.length > 0 && (
                <ul className='space-y-2'>
                  {sessionsQuery.data.items.map(item => (
                    <li key={item.id} className='rounded-2xl border border-gray-200 dark:border-gray-800 p-3'>
                      <div className='flex items-center justify-between gap-2'>
                        <button
                          type='button'
                          className='min-w-0 flex-1 text-left text-sm font-medium text-gray-900 dark:text-gray-100 hover:underline'
                          disabled={loadingSession}
                          onClick={() => void reloadSessionDetail(item.id)}
                        >
                          <span className='block truncate'>
                            Conversation · {item.revision} {item.revision === 1 ? 'turn' : 'turns'}
                          </span>
                          <span className='block text-xs font-normal text-gray-500 dark:text-gray-400'>
                            Updated {new Date(item.updatedAt).toLocaleString()}
                          </span>
                        </button>
                        {!isPendingDeletion && (
                          <Button
                            type='button'
                            variant='ghost'
                            className='h-8 px-2.5 text-xs text-red-700 dark:text-red-400'
                            onClick={() => setConfirmClearId(item.id)}
                          >
                            Clear
                          </Button>
                        )}
                      </div>
                      {confirmClearId === item.id && !isPendingDeletion && (
                        <div className='mt-2 flex items-center justify-between gap-2 rounded-xl bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs'>
                          <span className='font-medium text-red-800 dark:text-red-200'>Clear conversation?</span>
                          <div className='flex items-center gap-1.5'>
                            <Button type='button' variant='ghost' className='h-7 px-2 text-xs' onClick={() => setConfirmClearId(null)}>
                              Cancel
                            </Button>
                            <Button
                              type='button'
                              variant='danger'
                              className='h-7 px-2.5 text-xs'
                              isPending={clearingSession}
                              onClick={() => void handleClearSession(item.id)}
                            >
                              Confirm clear
                            </Button>
                          </div>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {sessionsQuery.isSuccess && totalSessionPages > 1 && (
                <div className='flex items-center justify-between text-xs text-gray-600 dark:text-gray-400'>
                  <Button
                    type='button'
                    variant='ghost'
                    className='h-8 px-2.5 text-xs'
                    disabled={historyPage <= 1}
                    onClick={() => setHistoryPage(p => Math.max(1, p - 1))}
                  >
                    Newer
                  </Button>
                  <span>Page {historyPage} of {totalSessionPages}</span>
                  <Button
                    type='button'
                    variant='ghost'
                    className='h-8 px-2.5 text-xs'
                    disabled={historyPage >= totalSessionPages}
                    onClick={() => setHistoryPage(p => Math.min(totalSessionPages, p + 1))}
                  >
                    Older
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <>
              {insightsQuery.isLoading && (
                <p role='status' className='text-xs text-gray-500 dark:text-gray-400'>Loading spending insights…</p>
              )}
              {insightsQuery.isError && (
                <div className='flex items-center justify-between rounded-2xl bg-gray-50 dark:bg-gray-800 px-3 py-2 text-xs text-gray-700 dark:text-gray-300'>
                  <span>Proactive insights are temporarily unavailable.</span>
                  <Button type='button' variant='ghost' className='h-7 px-2 text-xs' onClick={() => void insightsQuery.refetch()}>
                    Retry
                  </Button>
                </div>
              )}
              <InsightCards cards={visibleInsights} valuesVisible={valuesVisible} />

              <div ref={conversation} role='log' aria-label='Expense conversation' hidden={editing} className='min-h-24 space-y-2 overflow-y-auto'>
                {!entries.length && !historyTurns.length && (
                  <p className='rounded-2xl bg-gray-50 dark:bg-gray-800 p-3 text-sm text-gray-700 dark:text-gray-300'>
                    Try “I spent R$ 45,90 on lunch yesterday” or “How much did I spend last month?”
                  </p>
                )}
                {historyTurns.length > 0 && (
                  <p className='rounded-xl bg-gray-50 dark:bg-gray-800/70 px-3 py-1.5 text-xs text-gray-600 dark:text-gray-400'>
                    Exact wording and unfinished drafts are not saved across reloads. Send a new message to continue.
                  </p>
                )}
                {historyTurns.map(turn => (
                  <div key={`turn-${turn.revision}`} className='space-y-1.5'>
                    <div className='ml-auto w-fit max-w-full break-words rounded-2xl bg-teal-900/90 px-3 py-2 text-sm text-white'>
                      <p>{formatUserSummary(turn.user, valuesVisible)}</p>
                    </div>
                    <div className='w-fit max-w-full break-words rounded-2xl bg-gray-100 dark:bg-gray-800 px-3 py-2 text-sm text-gray-800 dark:text-gray-100'>
                      <p>{formatAssistantSummary(turn.assistant, valuesVisible)}</p>
                    </div>
                  </div>
                ))}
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
                {!isPendingDeletion && clarification?.options?.map(option => (
                  <Button key={option.id} type='button' variant='ghost' className='max-w-full text-sm' disabled={!!pending}
                    onClick={() => {
                      const field = clarification.field === 'accountName' ? 'bankAccountId' : 'categoryId';
                      void prepare({ label: option.name, draft: { ...clarification.draft, [field]: option.id } });
                    }}>
                    {option.name}
                  </Button>
                ))}
                {!isPendingDeletion && clarification?.action === 'create_account' && !creatingAccount && (
                  <Button type='button' variant='ghost' className='h-9 px-4 text-sm' disabled={!!pending}
                    onClick={() => setCreatingAccount(true)}>
                    Create an account
                  </Button>
                )}
                {!isPendingDeletion && selection && (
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
                {!isPendingDeletion && followUp?.kind === 'action_options' && (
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
                {!isPendingDeletion && followUp?.kind === 'ui_action' && (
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

              {pending && (
                <div className='flex items-center justify-between gap-2'>
                  <p role='status' className='text-sm text-gray-700 dark:text-gray-300'>
                    {pending === 'message'
                      ? (streamDelta || 'Preparing response…')
                      : pending === 'cancel'
                        ? 'Canceling preview…'
                        : 'Confirming change…'}
                  </p>
                  {pending === 'message' && (
                    <Button
                      type='button'
                      variant='ghost'
                      className='h-8 px-3 text-xs'
                      onClick={() => {
                        abortActiveStream();
                        setPending(undefined);
                        setError('Response stopped.');
                        if (sessionRef.current.id) {
                          void reloadSessionDetail(sessionRef.current.id);
                        }
                      }}
                    >
                      Stop
                    </Button>
                  )}
                </div>
              )}
              {!pending && dictation === 'recording' && <p role='status' className='text-sm text-teal-900 dark:text-teal-400'>Recording… {countdown}</p>}
              {!pending && dictation === 'transcribing' && <p role='status' className='text-sm text-gray-700 dark:text-gray-300'>Transcribing…</p>}
              {error && <p role='alert' className='text-sm text-red-700 dark:text-red-400'>{error}</p>}

              {!isPendingDeletion && creatingAccount && clarification ? (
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
              ) : !isPendingDeletion && proposal?.action === 'CREATE_EXPENSE' && editing ? (
                <ExpenseDetailsForm
                  preview={proposal.preview}
                  pending={!!pending}
                  onReview={draft => void prepare({ draft })}
                  onCancel={() => {
                    setError('');
                    setEditing(false);
                  }}
                />
              ) : !isPendingDeletion && proposal ? (
                <>
                  {!dictating && (
                    <div className='flex flex-wrap justify-end gap-2'>
                      <Button type='button' variant='ghost' disabled={!!pending} onClick={() => void handleCancelProposal()}>Cancel</Button>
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
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
