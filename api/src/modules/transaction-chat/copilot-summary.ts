import type { ExpenseChatAction, Prisma } from '@prisma/client';
import { INTENT_KINDS, type IntentKind } from './expense-intent';

export const CHAT_SUMMARY_VERSION = 1 as const;

export const CHAT_SUMMARY_STATUSES = [
  'ANSWERED',
  'PENDING',
  'CONFIRMED',
  'CANCELLED',
  'EXPIRED',
  'SUPERSEDED',
] as const;

export type ChatSummaryStatus = (typeof CHAT_SUMMARY_STATUSES)[number];

export const CHAT_REPLY_KINDS = [
  'clarification',
  'expense_selection',
  'proposal',
  'action_proposal',
  'action_options',
  'ui_action',
  'result',
  'unsupported',
  'notice',
] as const;

export type ChatReplyKind = (typeof CHAT_REPLY_KINDS)[number];

export const CHAT_MISSING_FIELDS = [
  'name',
  'amountCents',
  'dateText',
  'accountName',
  'categoryName',
  'accountType',
  'openingCents',
  'color',
] as const;

export type ChatMissingField = (typeof CHAT_MISSING_FIELDS)[number];

export const CHAT_SUMMARY_ACTIONS = [
  'CREATE_EXPENSE',
  'DELETE_EXPENSE',
  'CREATE_INCOME',
  'UPDATE_TRANSACTION',
  'DELETE_INCOME',
  'CREATE_ACCOUNT',
  'UPDATE_ACCOUNT',
  'DELETE_ACCOUNT',
  'show_amounts',
  'hide_amounts',
  'open_filters',
  'sign_out',
  'sign_in',
  'register',
] as const;

export type ChatSummaryAction = (typeof CHAT_SUMMARY_ACTIONS)[number];

export interface ChatSummaryV1 {
  version: 1;
  intentKind?: IntentKind;
  replyKind?: ChatReplyKind;
  action?: ChatSummaryAction;
  missingField?: ChatMissingField;
  amountCents?: number;
  localDate?: string;
  status: ChatSummaryStatus;
}

const INTENT_KIND_SET: ReadonlySet<string> = new Set(INTENT_KINDS);
const REPLY_KIND_SET: ReadonlySet<string> = new Set(CHAT_REPLY_KINDS);
const ACTION_SET: ReadonlySet<string> = new Set(CHAT_SUMMARY_ACTIONS);
const MISSING_FIELD_SET: ReadonlySet<string> = new Set(CHAT_MISSING_FIELDS);
const STATUS_SET: ReadonlySet<string> = new Set(CHAT_SUMMARY_STATUSES);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function sanitizeChatSummary(raw: Partial<ChatSummaryV1> & { status?: string }): ChatSummaryV1 {
  const status: ChatSummaryStatus =
    typeof raw.status === 'string' && STATUS_SET.has(raw.status)
      ? (raw.status as ChatSummaryStatus)
      : 'ANSWERED';

  const summary: ChatSummaryV1 = {
    version: CHAT_SUMMARY_VERSION,
    status,
  };

  if (typeof raw.intentKind === 'string' && INTENT_KIND_SET.has(raw.intentKind)) {
    summary.intentKind = raw.intentKind as IntentKind;
  }
  if (typeof raw.replyKind === 'string' && REPLY_KIND_SET.has(raw.replyKind)) {
    summary.replyKind = raw.replyKind as ChatReplyKind;
  }
  if (typeof raw.action === 'string' && ACTION_SET.has(raw.action)) {
    summary.action = raw.action as ChatSummaryAction;
  }
  if (typeof raw.missingField === 'string' && MISSING_FIELD_SET.has(raw.missingField)) {
    summary.missingField = raw.missingField as ChatMissingField;
  }
  if (
    typeof raw.amountCents === 'number' &&
    Number.isInteger(raw.amountCents) &&
    Number.isSafeInteger(raw.amountCents)
  ) {
    summary.amountCents = raw.amountCents;
  }
  if (typeof raw.localDate === 'string' && ISO_DATE_RE.test(raw.localDate)) {
    summary.localDate = raw.localDate;
  }

  return summary;
}

export function summaryToPrismaJson(summary: ChatSummaryV1): Prisma.InputJsonObject {
  return sanitizeChatSummary(summary) as unknown as Prisma.InputJsonObject;
}

export function parseStoredSummary(value: unknown): ChatSummaryV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { version: CHAT_SUMMARY_VERSION, status: 'ANSWERED' };
  }
  return sanitizeChatSummary(value as Partial<ChatSummaryV1>);
}

export function actionToIntentKind(action?: ExpenseChatAction | string): IntentKind | undefined {
  switch (action) {
    case 'CREATE_EXPENSE':
      return 'create_expense';
    case 'DELETE_EXPENSE':
      return 'delete_expense';
    case 'CREATE_INCOME':
      return 'create_income';
    case 'UPDATE_TRANSACTION':
      return 'update_transaction';
    case 'DELETE_INCOME':
      return 'delete_income';
    case 'CREATE_ACCOUNT':
      return 'create_account';
    case 'UPDATE_ACCOUNT':
      return 'update_account';
    case 'DELETE_ACCOUNT':
      return 'delete_account';
    default:
      return typeof action === 'string' && INTENT_KIND_SET.has(action)
        ? (action as IntentKind)
        : undefined;
  }
}

export function isPreviewReplyKind(kind: string): boolean {
  return kind === 'proposal' || kind === 'action_proposal' || kind === 'action_options';
}
