import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from 'src/shared/database/prisma.service';
import {
  hashAuditIp,
  sanitizeAuditMetadata,
  sanitizeResourceId,
  sanitizeUserAgent,
} from './audit-log.sanitizer';
import type {
  AuditLogInput,
  AuditLogListResult,
  ListAuditLogsOptions,
} from './audit-log.types';

const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

@Injectable()
export class AuditLogService {
  private readonly logger = new Logger(AuditLogService.name);

  constructor(private readonly prisma: PrismaService) {}

  async record(input: AuditLogInput, tx?: Prisma.TransactionClient): Promise<void> {
    const metadata = sanitizeAuditMetadata(input.metadata);
    const data: Prisma.AuditLogUncheckedCreateInput = {
      userId: input.userId ?? null,
      action: input.action,
      outcome: input.outcome,
      resourceType: input.resourceType ?? null,
      resourceId: sanitizeResourceId(input.resourceId),
      ipHash: hashAuditIp(input.clientIp),
      userAgent: sanitizeUserAgent(input.userAgent),
      ...(metadata !== undefined ? { metadata } : {}),
    };

    if (tx) {
      await tx.auditLog.create({ data });
      return;
    }

    try {
      await this.prisma.auditLog.create({ data });
    } catch (err) {
      this.logger.error(
        JSON.stringify({
          event: 'audit_log_write_failed',
          action: input.action,
          reason: err instanceof Error ? err.message : 'unknown',
        }),
      );
    }
  }

  async listForUser(
    userId: string,
    options: ListAuditLogsOptions = {},
  ): Promise<AuditLogListResult> {
    const page = Number.isInteger(options.page) && (options.page ?? 0) >= 1
      ? (options.page as number)
      : DEFAULT_PAGE;
    const rawPageSize = Number.isInteger(options.pageSize) && (options.pageSize ?? 0) >= 1
      ? (options.pageSize as number)
      : DEFAULT_PAGE_SIZE;
    const pageSize = Math.min(rawPageSize, MAX_PAGE_SIZE);

    const actionFilter = options.action?.trim();
    const where: Prisma.AuditLogWhereInput = {
      userId,
      ...(actionFilter ? { action: actionFilter } : {}),
    };

    const [total, rows] = await Promise.all([
      this.prisma.auditLog.count({ where }),
      this.prisma.auditLog.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          action: true,
          outcome: true,
          resourceType: true,
          resourceId: true,
          metadata: true,
          createdAt: true,
        },
      }),
    ]);

    return {
      items: rows.map(row => ({
        id: row.id,
        action: row.action,
        outcome: row.outcome,
        resourceType: row.resourceType,
        resourceId: row.resourceId,
        metadata: row.metadata,
        createdAt: row.createdAt.toISOString(),
      })),
      page,
      pageSize,
      total,
      hasMore: page * pageSize < total,
    };
  }
}
