import { httpClient } from './httpClient';
import {
  isStreamingSupported,
  streamCopilotTurn,
  type StreamCopilotCallbacks,
} from './copilotStream';

export type ExpenseDraft = {
  kind?: 'create_expense' | 'create_income';
  name?: string;
  amountCents?: number;
  dateText?: string;
  accountName?: string;
  categoryName?: string;
  bankAccountId?: string;
  categoryId?: string;
};

export type StepProgress = {
  current: number;
  total: number;
};

export type QueuedChatStep = {
  kind: string;
  name?: string;
  amountCents?: number;
  dateText?: string;
  accountName?: string;
  categoryName?: string;
  transactionType?: 'INCOME' | 'OUTCOME';
  accountType?: 'CHECKING' | 'INVESTMENT' | 'CASH';
  color?: string;
  openingCents?: number;
  targetName?: string;
  targetAccount?: string;
  targetDate?: string;
  targetAmountCents?: number;
  endDate?: string;
};

export type QueueMetadata = {
  stepProgress?: StepProgress;
  remainingSteps?: QueuedChatStep[];
  pendingAccountStep?: QueuedChatStep;
};

export type Clarification = {
  kind: 'clarification';
  draft: ExpenseDraft;
  field: 'name' | 'amountCents' | 'dateText' | 'accountName' | 'categoryName';
  message: string;
  options?: { id: string; name: string }[];
  action?: 'create_account';
} & QueueMetadata;

type ExpensePreview = {
  name: string;
  amountCents: number;
  date: string;
  account: string;
  bankAccountId: string;
};

type CreateExpensePreview = ExpensePreview & { category: string; categoryId: string };
type DeleteExpensePreview = ExpensePreview & { category: string | null; categoryId: string | null };

export type ExpenseProposal = {
  kind: 'proposal';
  proposalId: string;
} & (
  | { action: 'CREATE_EXPENSE'; preview: CreateExpensePreview }
  | { action: 'DELETE_EXPENSE'; preview: DeleteExpensePreview }
) &
  QueueMetadata;

export type ExpenseSelection = {
  kind: 'expense_selection';
  message: string;
  options: (Pick<ExpensePreview, 'name' | 'amountCents' | 'date' | 'account'> & { id: string })[];
} & QueueMetadata;

export type ChatRow = { label: string; detail?: string };
export type ActionProposal = {
  kind: 'action_proposal';
  action: 'CREATE_INCOME' | 'UPDATE_TRANSACTION' | 'DELETE_INCOME' | 'CREATE_ACCOUNT' | 'UPDATE_ACCOUNT' | 'DELETE_ACCOUNT';
  proposalId: string;
  message: string;
  fields: Required<ChatRow>[];
} & QueueMetadata;
export type ActionSelection = { kind: 'action_options'; message: string; options: ActionProposal[] } & QueueMetadata;
export type DashboardChatAction = 'show_amounts' | 'hide_amounts' | 'open_filters' | 'sign_out' | 'sign_in' | 'register';
export type DashboardChatReply = { kind: 'ui_action'; action: DashboardChatAction; message: string } & QueueMetadata;
export type ChatReply =
  | Clarification
  | ExpenseSelection
  | ExpenseProposal
  | ActionProposal
  | ActionSelection
  | DashboardChatReply
  | ({ kind: 'result'; message: string; rows: ChatRow[] } & QueueMetadata)
  | ({ kind: 'unsupported' | 'notice'; message: string } & QueueMetadata);

export type PrepareExpenseInput = {
  correction?: boolean;
  message?: string;
  draft?: ExpenseDraft;
  missingField?: Clarification['field'];
  deleteExpenseId?: string;
  queuedStep?: QueuedChatStep;
  remainingSteps?: QueuedChatStep[];
  stepProgress?: StepProgress;
  sessionId?: string;
  expectedRevision?: number;
};

export type SessionTurnResult = {
  sessionId: string;
  revision: number;
  reply: ChatReply;
};

export type ChatSession = {
  id: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
};

export type ChatSummaryStatus = 'ANSWERED' | 'PENDING' | 'CONFIRMED' | 'CANCELLED' | 'EXPIRED' | 'SUPERSEDED';

export type ChatTurnMessage = {
  version: 1;
  intentKind?: string;
  replyKind?: string;
  action?: string;
  missingField?: string;
  amountCents?: number;
  localDate?: string;
  status: ChatSummaryStatus;
  createdAt: string;
};

export type ChatTurn = {
  revision: number;
  user: ChatTurnMessage;
  assistant: ChatTurnMessage;
};

export type ListChatSessionsResponse = {
  items: ChatSession[];
  page: number;
  pageSize: number;
  total: number;
};

export type GetChatSessionResponse = ChatSession & {
  turns: ChatTurn[];
  page: number;
  pageSize: number;
  total: number;
};

export type BudgetInsightCard = {
  kind: 'budget';
  month: string;
  timeZone: string;
  categoryId: string;
  categoryName: string;
  spent: number;
  monthlyLimit: number;
  utilizationPercent: number;
  status: 'warning' | 'exceeded';
};

export type SpikeInsightCard = {
  kind: 'spike';
  month: string;
  previousMonth: string;
  timeZone: string;
  currentOutcome: number;
  previousOutcome: number;
  increasePercent: number;
};

export type UnbudgetedInsightCard = {
  kind: 'unbudgeted';
  month: string;
  timeZone: string;
  categoryId: string | null;
  categoryName: string;
  total: number;
};

export type CopilotInsightCard =
  | BudgetInsightCard
  | SpikeInsightCard
  | UnbudgetedInsightCard;

export const expenseChatService = {
  async createSession(): Promise<ChatSession> {
    const { data } = await httpClient.post<ChatSession>('/transaction-chat/sessions', {});
    return data;
  },

  async listSessions(page = 1, pageSize = 20): Promise<ListChatSessionsResponse> {
    const { data } = await httpClient.get<ListChatSessionsResponse>('/transaction-chat/sessions', {
      params: { page, pageSize },
    });
    return data;
  },

  async getSession(sessionId: string, page = 1, pageSize = 20): Promise<GetChatSessionResponse> {
    const { data } = await httpClient.get<GetChatSessionResponse>(
      `/transaction-chat/sessions/${sessionId}`,
      { params: { page, pageSize } },
    );
    return data;
  },

  async deleteSession(sessionId: string): Promise<void> {
    await httpClient.delete(`/transaction-chat/sessions/${sessionId}`);
  },

  async cancelSessionPreview(
    sessionId: string,
    expectedRevision?: number,
  ): Promise<{ sessionId: string; revision: number }> {
    const { data } = await httpClient.post<{ sessionId: string; revision: number }>(
      `/transaction-chat/sessions/${sessionId}/cancel`,
      expectedRevision !== undefined ? { expectedRevision } : {},
    );
    return data;
  },

  async getInsights(timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone): Promise<{ items: CopilotInsightCard[] }> {
    const { data } = await httpClient.get<{ items: CopilotInsightCard[] }>(
      '/transaction-chat/insights',
      { params: { timeZone } },
    );
    return data;
  },

  async prepare(input: PrepareExpenseInput): Promise<ChatReply> {
    const { data } = await httpClient.post<ChatReply>('/transaction-chat/messages', {
      ...input,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    return data;
  },

  async prepareInSession(
    input: PrepareExpenseInput & { sessionId: string; expectedRevision: number },
    callbacks?: StreamCopilotCallbacks,
    signal?: AbortSignal,
  ): Promise<SessionTurnResult> {
    if (!isStreamingSupported()) {
      const { data } = await httpClient.post<SessionTurnResult>(
        '/transaction-chat/messages',
        {
          ...input,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
        { signal },
      );
      return data;
    }
    return streamCopilotTurn(input, callbacks, signal);
  },

  async confirm(proposalId: string) {
    await httpClient.post(`/transaction-chat/proposals/${proposalId}/confirm`);
  },

  async transcribe(audio: Blob, signal?: AbortSignal) {
    const formData = new FormData();
    const extension = audio.type.toLowerCase().includes('mp4') ? 'mp4' : 'webm';
    formData.append('audio', audio, `dictation.${extension}`);
    const { data } = await httpClient.post<{ text: string }>('/transaction-chat/transcriptions', formData, { signal });
    return data;
  },
};
