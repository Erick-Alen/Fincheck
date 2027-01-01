import type { AuditOutcome, Prisma } from '@prisma/client';

export type AuditAction =
  | 'AUTH_SIGNUP'
  | 'AUTH_SIGNIN_SUCCESS'
  | 'AUTH_SIGNIN_FAILED'
  | 'AUTH_EMAIL_VERIFIED'
  | 'AUTH_PASSWORD_RESET_REQUESTED'
  | 'AUTH_PASSWORD_RESET_COMPLETED'
  | 'AUTH_PASSWORD_RESET_FAILED'
  | 'AUTH_OAUTH_LOGIN_COMPLETED'
  | 'AUTH_OAUTH_LOGIN_FAILED'
  | 'AUTH_OAUTH_LINKED'
  | 'AUTH_OAUTH_UNLINKED'
  | 'AUTH_OTP_REQUESTED'
  | 'AUTH_OTP_VERIFIED'
  | 'AUTH_OTP_FAILED'
  | 'AUTH_REFRESH_ROTATED'
  | 'AUTH_REFRESH_REUSE_DETECTED'
  | 'AUTH_REFRESH_FAILED'
  | 'AUTH_SIGNOUT'
  | 'AUTH_CSRF_REJECTED'
  | 'USER_PASSWORD_CHANGED'
  | 'USER_PASSWORD_CHANGE_FAILED'
  | 'USER_DELETION_REQUESTED'
  | 'USER_DELETION_CONFIRMED'
  | 'USER_ACCOUNT_REACTIVATED'
  | 'USER_ACCOUNT_PURGED'
  | 'USER_DATA_EXPORTED'
  | 'TRANSACTION_CREATED'
  | 'TRANSACTION_UPDATED'
  | 'TRANSACTION_DELETED'
  | 'BANK_ACCOUNT_CREATED'
  | 'BANK_ACCOUNT_UPDATED'
  | 'BANK_ACCOUNT_DELETED'
  | 'CHAT_TRANSCRIPTION_REJECTED'
  | 'CHAT_MESSAGE_REJECTED'
  | 'BUDGET_UPSERTED'
  | 'BUDGET_DELETED'
  | 'STATEMENT_IMPORT_COMMITTED';

export type AuditResourceType =
  | 'user'
  | 'session'
  | 'oauth_account'
  | 'transaction'
  | 'bank_account'
  | 'auth'
  | 'chat_transcription'
  | 'chat_message'
  | 'category_budget'
  | 'statement_import_batch';

export interface AuditLogInput {
  userId?: string | null;
  action: AuditAction;
  outcome: AuditOutcome;
  resourceType?: AuditResourceType | null;
  resourceId?: string | null;
  clientIp?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface ListAuditLogsOptions {
  page?: number;
  pageSize?: number;
  action?: string;
}

export interface AuditLogItem {
  id: string;
  action: string;
  outcome: AuditOutcome;
  resourceType: string | null;
  resourceId: string | null;
  metadata: Prisma.JsonValue | null;
  createdAt: string;
}

export interface AuditLogListResult {
  items: AuditLogItem[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}
