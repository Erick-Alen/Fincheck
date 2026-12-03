import { httpClient } from './httpClient';

export type ExpenseDraft = {
  name?: string;
  amountCents?: number;
  dateText?: string;
  accountName?: string;
  categoryName?: string;
  bankAccountId?: string;
  categoryId?: string;
};

export type Clarification = {
  kind: 'clarification';
  draft: ExpenseDraft;
  field: 'name' | 'amountCents' | 'dateText' | 'accountName' | 'categoryName';
  message: string;
  options?: { id: string; name: string }[];
};

export type ExpenseProposal = {
  kind: 'proposal';
  proposalId: string;
  preview: {
    name: string;
    amountCents: number;
    date: string;
    account: string;
    category: string;
  };
};

type ChatReply = Clarification | ExpenseProposal | { kind: 'unsupported'; message: string };

export const expenseChatService = {
  async prepare(input: { message?: string; draft?: ExpenseDraft; missingField?: Clarification['field'] }) {
    const { data } = await httpClient.post<ChatReply>('/transaction-chat/messages', {
      ...input,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    return data;
  },

  async confirm(proposalId: string) {
    await httpClient.post(`/transaction-chat/proposals/${proposalId}/confirm`);
  },
};
