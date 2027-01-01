import type {
  ChatTurnMessage,
  CopilotInsightCard,
} from '@/app/services/expenseChatService';

const formatBrl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

export function formatCopilotMoney(amount: number, valuesVisible: boolean): string {
  return valuesVisible ? formatBrl.format(amount) : '••••••';
}

const USER_INTENT_LABELS: Record<string, string> = {
  create_expense: 'Requested expense',
  delete_expense: 'Requested expense deletion',
  create_income: 'Requested income',
  delete_income: 'Requested income deletion',
  update_transaction: 'Requested transaction edit',
  list_transactions: 'Listed transactions',
  get_balance: 'Checked balance',
  list_accounts: 'Listed accounts',
  list_categories: 'Listed categories',
  create_account: 'Requested new account',
  update_account: 'Requested account edit',
  delete_account: 'Requested account deletion',
  show_amounts: 'Requested show amounts',
  hide_amounts: 'Requested hide amounts',
  open_filters: 'Requested filters',
  view_profile: 'Viewed profile',
  sign_out: 'Requested sign out',
  sign_in: 'Requested sign in',
  register: 'Requested registration',
  unsupported: 'Unsupported request',
};

const ASSISTANT_STATUS_LABELS: Record<string, string> = {
  CONFIRMED: 'Preview confirmed',
  CANCELLED: 'Preview canceled',
  PENDING: 'Preview pending',
  EXPIRED: 'Preview expired',
  SUPERSEDED: 'Preview superseded',
};

const MISSING_FIELD_LABELS: Record<string, string> = {
  name: 'description',
  amountCents: 'amount',
  dateText: 'date',
  accountName: 'account',
  categoryName: 'category',
  accountType: 'account type',
  openingCents: 'opening balance',
  color: 'color',
};

export function formatUserSummary(msg: ChatTurnMessage, valuesVisible: boolean): string {
  const parts: string[] = [
    (msg.intentKind && USER_INTENT_LABELS[msg.intentKind]) || 'Sent request',
  ];
  if (typeof msg.amountCents === 'number') {
    parts.push(formatCopilotMoney(msg.amountCents / 100, valuesVisible));
  }
  if (msg.localDate) {
    parts.push(msg.localDate);
  }
  return parts.join(' · ');
}

export function formatAssistantSummary(msg: ChatTurnMessage, valuesVisible: boolean): string {
  const parts: string[] = [];
  if (msg.status !== 'ANSWERED' && ASSISTANT_STATUS_LABELS[msg.status]) {
    parts.push(ASSISTANT_STATUS_LABELS[msg.status]);
  } else if (msg.replyKind === 'clarification' && msg.missingField) {
    parts.push(`Asked for ${MISSING_FIELD_LABELS[msg.missingField] ?? 'details'}`);
  } else if (msg.replyKind === 'unsupported') {
    parts.push('Unsupported request');
  } else if (msg.replyKind === 'result') {
    parts.push('Answered query');
  } else {
    parts.push('Reply recorded');
  }

  if (typeof msg.amountCents === 'number') {
    parts.push(formatCopilotMoney(msg.amountCents / 100, valuesVisible));
  }
  if (msg.localDate) {
    parts.push(msg.localDate);
  }
  return parts.join(' · ');
}

export function insightCardKey(card: CopilotInsightCard): string {
  return `${card.kind}:${card.month}`;
}

export function mergeInsightCards(
  base: CopilotInsightCard[],
  incoming: CopilotInsightCard[],
): CopilotInsightCard[] {
  const map = new Map<string, CopilotInsightCard>();
  for (const card of base) {
    map.set(insightCardKey(card), card);
  }
  for (const card of incoming) {
    map.set(insightCardKey(card), card);
  }
  const order: Record<CopilotInsightCard['kind'], number> = {
    budget: 0,
    spike: 1,
    unbudgeted: 2,
  };
  return [...map.values()].sort((a, b) => order[a.kind] - order[b.kind]).slice(0, 3);
}
