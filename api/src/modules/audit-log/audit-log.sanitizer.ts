import type { Prisma } from '@prisma/client';
import * as crypto from 'node:crypto';

const MAX_USER_AGENT_LENGTH = 128;
const MAX_STRING_VALUE_LENGTH = 128;

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,})?\b/g;
const IPV4_PATTERN = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const IPV6_PATTERN =
  /(?:[0-9A-Fa-f]{1,4}:){1,7}:(?:[0-9A-Fa-f]{1,4}:){0,6}[0-9A-Fa-f]{1,4}|(?:\b[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}\b|::1\b/g;
const KEY_SECRET_PATTERN =
  /\b(?:Bearer|Basic|token|access_token|refresh_token|fincheck_refresh_token|fincheck_oauth_nonce|code|otp|password|passwd|secret|authorization|cookie)\s*[:=]?\s*[^\s,;]+/gi;
const OPAQUE_TOKEN_PATTERN =
  /\b(?![0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b)[A-Za-z0-9_-]{32,}\b/g;
const CONTROL_CHARS_PATTERN = /[\x00-\x1f\x7f]/g;

export const ALLOWED_METADATA_KEYS: ReadonlySet<string> = new Set([
  'via',
  'provider',
  'createdUser',
  'linkedExisting',
  'familyId',
  'reason',
  'route',
  'initial',
  'sessionsRevokedCount',
  'revokedCount',
  'tokenVersionBumped',
  'accountsCount',
  'categoriesCount',
  'transactionsCount',
  'purgedCount',
  'scheduledPurgeAt',
  'delivered',
  'matched',
  'newlyVerified',
  'transactionType',
  'bankAccountType',
]);

function scrubSensitiveText(value: string, maxLength: number): string {
  const cleaned = value
    .replace(CONTROL_CHARS_PATTERN, ' ')
    .replace(EMAIL_PATTERN, '[REDACTED]')
    .replace(JWT_PATTERN, '[REDACTED]')
    .replace(KEY_SECRET_PATTERN, '[REDACTED]')
    .replace(IPV6_PATTERN, '[REDACTED]')
    .replace(IPV4_PATTERN, '[REDACTED]')
    .replace(OPAQUE_TOKEN_PATTERN, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

export function hashAuditIp(
  ip: string | null | undefined,
  envConfig: NodeJS.ProcessEnv = process.env,
): string | null {
  const normalized = ip?.trim();
  if (!normalized || normalized.toLowerCase() === 'unknown') {
    return null;
  }
  const secret =
    envConfig.AUDIT_LOG_HMAC_SECRET?.trim() ||
    envConfig.JWT_SECRET?.trim() ||
    'fincheck-audit-ip-default';
  return crypto
    .createHmac('sha256', secret)
    .update(`fincheck-audit-ip:v1:${normalized}`)
    .digest('hex');
}

export function sanitizeUserAgent(userAgent: string | null | undefined): string | null {
  if (!userAgent) {
    return null;
  }
  const cleaned = scrubSensitiveText(userAgent, MAX_USER_AGENT_LENGTH);
  return cleaned.length > 0 ? cleaned : null;
}

export function sanitizeResourceId(resourceId: string | null | undefined): string | null {
  if (!resourceId) {
    return null;
  }
  const cleaned = scrubSensitiveText(resourceId, MAX_STRING_VALUE_LENGTH);
  return cleaned.length > 0 ? cleaned : null;
}

export function sanitizeAuditMetadata(
  raw: Record<string, unknown> | null | undefined,
): Prisma.InputJsonObject | undefined {
  if (!raw) {
    return undefined;
  }

  const sanitized: Record<string, Prisma.InputJsonValue | null> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_METADATA_KEYS.has(key)) {
      continue;
    }
    if (value === undefined) {
      continue;
    }
    if (value === null) {
      sanitized[key] = null;
      continue;
    }
    if (typeof value === 'boolean') {
      sanitized[key] = value;
      continue;
    }
    if (typeof value === 'number') {
      if (Number.isFinite(value)) {
        sanitized[key] = value;
      }
      continue;
    }
    if (typeof value === 'string') {
      sanitized[key] = scrubSensitiveText(value, MAX_STRING_VALUE_LENGTH);
    }
  }

  return Object.keys(sanitized).length > 0 ? (sanitized as Prisma.InputJsonObject) : undefined;
}
