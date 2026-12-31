import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  PayloadTooLargeException,
  UnauthorizedException,
} from '@nestjs/common';
import type {
  Prisma,
  StatementImportBatch,
  StatementImportItem,
  StatementImportStatus,
  StatementImportSuggestionSource,
  TransactionType,
} from '@prisma/client';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const multer = require('multer') as (options: object) => {
  any: () => (req: Request, res: Response, cb: (err?: unknown) => void) => void;
};
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { memoryStorage } = require('multer') as { memoryStorage: () => object };
import { PrismaService } from 'src/shared/database/prisma.service';
import { calendarFormatter } from 'src/shared/dates/local-calendar';
import type { AuditRequestContext } from 'src/shared/http/request-context';
import { AuditLogService } from '../audit-log/audit-log.service';
import type {
  CommitStatementImportDto,
  PaginationQueryDto,
  UpdateStatementImportItemDto,
} from './dto/statement-imports.dto';
import {
  MAX_STATEMENT_FILE_BYTES,
  validateIanaTimeZone,
  validateStatementEnvelope,
} from './statement-envelope';
import { sha256Hex } from './statement-identity';
import {
  resolveStatementImportConfig,
  type StatementImportRuntimeConfig,
} from './statement-import.config';
import { StatementImportProcessor } from './statement-import.processor';
import {
  createStatementImportQueue,
  type BullMqFactories,
  type StatementImportQueuePort,
} from './statement-import.queue';
import { assertLocalDayRoundTrip } from './statement-parser';
import { validateSafeText } from './statement-safety';

const MAX_OUTSTANDING_BATCHES_PER_USER = 3;
const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const RECOVERY_INTERVAL_MS = 30_000;
const CLEANUP_INTERVAL_MS = 60_000;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface StatementImportSummaryProjection {
  id: string;
  bankAccountId: string;
  timeZone: string;
  createdAt: string;
  status: StatementImportStatus;
  revision: number;
  totalRows: number;
  duplicateCount: number;
  skippedCount: number;
  unresolvedCount: number;
  importedCount: number;
  errorMessage: string | null;
}

export interface StatementImportItemProjection {
  id: string;
  rowNumber: number;
  day: string;
  signedAmountCents: number;
  name: string;
  type: TransactionType;
  categoryId: string | null;
  suggestionSource: 'keyword' | 'model' | 'manual' | 'none';
  duplicate: boolean;
  skip: boolean;
  transactionId: string | null;
}

interface UploadedFile {
  fieldname?: string;
  originalname?: string;
  mimetype?: string;
  buffer?: Buffer;
  size?: number;
}

type MultipartRequest = Request & {
  files?: UploadedFile[];
  body?: Record<string, unknown>;
};

function serializeSummary(
  batch: Pick<
    StatementImportBatch,
    | 'id'
    | 'bankAccountId'
    | 'timeZone'
    | 'createdAt'
    | 'status'
    | 'revision'
    | 'totalRows'
    | 'duplicateCount'
    | 'skippedCount'
    | 'unresolvedCount'
    | 'importedCount'
    | 'errorMessage'
  >,
): StatementImportSummaryProjection {
  return {
    id: batch.id,
    bankAccountId: batch.bankAccountId,
    timeZone: batch.timeZone,
    createdAt: batch.createdAt.toISOString(),
    status: batch.status,
    revision: batch.revision,
    totalRows: batch.totalRows,
    duplicateCount: batch.duplicateCount,
    skippedCount: batch.skippedCount,
    unresolvedCount: batch.unresolvedCount,
    importedCount: batch.importedCount,
    errorMessage: batch.errorMessage,
  };
}

function serializeSuggestionSource(
  source: StatementImportSuggestionSource,
): 'keyword' | 'model' | 'manual' | 'none' {
  switch (source) {
    case 'KEYWORD':
      return 'keyword';
    case 'MODEL':
      return 'model';
    case 'MANUAL':
      return 'manual';
    default:
      return 'none';
  }
}

function serializeItem(
  item: Pick<
    StatementImportItem,
    | 'id'
    | 'rowNumber'
    | 'day'
    | 'signedAmountCents'
    | 'name'
    | 'type'
    | 'categoryId'
    | 'suggestionSource'
    | 'duplicate'
    | 'skip'
    | 'transactionId'
  >,
): StatementImportItemProjection {
  return {
    id: item.id,
    rowNumber: item.rowNumber,
    day: item.day,
    signedAmountCents: item.signedAmountCents,
    name: item.name,
    type: item.type,
    categoryId: item.categoryId,
    suggestionSource: serializeSuggestionSource(item.suggestionSource),
    duplicate: item.duplicate,
    skip: item.skip,
    transactionId: item.transactionId,
  };
}

function parseStatementMultipart(
  req: MultipartRequest,
  res: Response,
): Promise<{ file: UploadedFile; bankAccountId: string; timeZone: string }> {
  const upload = multer({
    storage: memoryStorage(),
    limits: {
      // busboy treats fileSize & parts as strict/exclusive bounds in some versions;
      // allow +1 here and enforce exact MAX_STATEMENT_FILE_BYTES + exact 2 fields below.
      fileSize: MAX_STATEMENT_FILE_BYTES + 1,
      files: 1,
      fields: 3,
      fieldSize: 128,
      parts: 4,
    },
  }).any();

  return new Promise((resolve, reject) => {
    upload(req, res, (err?: unknown) => {
      if (err) {
        const code =
          typeof err === 'object' && err !== null ? (err as { code?: string }).code : undefined;
        if (code === 'LIMIT_FILE_SIZE') {
          reject(new PayloadTooLargeException('Statement file exceeds the 5 MiB limit.'));
          return;
        }
        reject(new BadRequestException('Invalid multipart upload.'));
        return;
      }

      const files = Array.isArray(req.files) ? req.files : [];
      if (files.length !== 1 || files[0].fieldname !== 'file') {
        reject(new BadRequestException('Exactly one file field named "file" is required.'));
        return;
      }

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const keys = Object.keys(body);
      const allowedKeys = new Set(['bankAccountId', 'timeZone']);
      if (keys.length !== 2 || keys.some(k => !allowedKeys.has(k))) {
        reject(
          new BadRequestException('Multipart form must contain only bankAccountId and timeZone.'),
        );
        return;
      }

      const rawAccountId = body.bankAccountId;
      const rawTimeZone = body.timeZone;
      if (typeof rawAccountId !== 'string' || !UUID_REGEX.test(rawAccountId.trim())) {
        reject(new BadRequestException('bankAccountId must be a valid UUID.'));
        return;
      }

      try {
        const timeZone = validateIanaTimeZone(
          typeof rawTimeZone === 'string' ? rawTimeZone : undefined,
        );
        resolve({
          file: files[0],
          bankAccountId: rawAccountId.trim().toLowerCase(),
          timeZone,
        });
      } catch (tzErr) {
        reject(tzErr);
      }
    });
  });
}

function isUniqueConstraintError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const code = (err as { code?: string }).code;
  return code === 'P2002' || code === '23505';
}

export interface StatementImportsServiceOptions {
  config?: StatementImportRuntimeConfig;
  bullMqFactories?: BullMqFactories;
  disableTimers?: boolean;
  startWorker?: boolean;
}

@Injectable()
export class StatementImportsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StatementImportsService.name);
  private readonly config: StatementImportRuntimeConfig;
  private queue: StatementImportQueuePort;
  private recoveryTimer?: ReturnType<typeof setInterval>;
  private cleanupTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly processor: StatementImportProcessor,
    private readonly auditLog: AuditLogService,
    @Optional() private readonly options?: StatementImportsServiceOptions,
  ) {
    this.config = options?.config ?? resolveStatementImportConfig(process.env);
    this.queue = createStatementImportQueue(
      this.config,
      batchId => this.processor.processBatch(batchId),
      {
        startWorker: options?.startWorker ?? true,
        factories: options?.bullMqFactories,
      },
    );
  }

  getQueue(): StatementImportQueuePort {
    return this.queue;
  }

  setQueueForTesting(queue: StatementImportQueuePort): void {
    this.queue = queue;
  }

  onModuleInit(): void {
    if (this.options?.disableTimers) {
      return;
    }

    // Kick off initial recovery asynchronously on startup
    const startupTimer = setTimeout(() => {
      void this.triggerRecoveryScan();
    }, 50);
    startupTimer.unref?.();

    this.recoveryTimer = setInterval(() => {
      void this.triggerRecoveryScan();
    }, RECOVERY_INTERVAL_MS);
    this.recoveryTimer.unref?.();

    this.cleanupTimer = setInterval(() => {
      void this.processor.runCleanupPass().catch(err => {
        this.logger.warn(
          JSON.stringify({
            event: 'statement_import_cleanup_failed',
            errorName: err instanceof Error ? err.name : 'CleanupError',
          }),
        );
      });
    }, CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = undefined;
    }
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
    await this.queue.close();
  }

  async triggerRecoveryScan(now: Date = new Date()): Promise<number> {
    try {
      const ids = await this.processor.findRecoverableBatchIds(now);
      for (const id of ids) {
        await this.queue.enqueue(id);
      }
      return ids.length;
    } catch (err) {
      this.logger.warn(
        JSON.stringify({
          event: 'statement_import_recovery_failed',
          errorName: err instanceof Error ? err.name : 'RecoveryError',
        }),
      );
      return 0;
    }
  }

  async uploadStatement(
    userId: string,
    req: Request,
    res: Response,
  ): Promise<{ id: string; status: 'PENDING' }> {
    const { file, bankAccountId, timeZone } = await parseStatementMultipart(
      req as MultipartRequest,
      res,
    );

    const buffer = file.buffer ?? Buffer.alloc(0);
    const { format } = validateStatementEnvelope({
      buffer,
      originalname: file.originalname,
      mimetype: file.mimetype,
    });

    const fileHash = sha256Hex(buffer);

    const batch = await this.prisma.$transaction(async tx => {
      const ownerRows = await tx.$queryRaw<
        Array<{ id: string; deleted_at: Date | null; scheduled_purge_at: Date | null }>
      >`
        SELECT "id", "deleted_at", "scheduled_purge_at"
        FROM "users"
        WHERE "id" = ${userId}::uuid
        FOR UPDATE
      `;
      const owner = ownerRows[0];
      if (!owner) {
        throw new UnauthorizedException('Invalid access token');
      }
      if (owner.deleted_at !== null) {
        throw new ForbiddenException({
          message:
            'Account is scheduled for deletion (read-only mode). Reactivate your account to make changes.',
          code: 'ACCOUNT_PENDING_DELETION',
          scheduledPurgeAt: owner.scheduled_purge_at,
        });
      }

      const account = await tx.bankAccount.findFirst({
        where: { id: bankAccountId, userId },
        select: { id: true },
      });
      if (!account) {
        throw new NotFoundException('Bank account not found.');
      }

      const outstanding = await tx.statementImportBatch.count({
        where: {
          userId,
          status: { in: ['PENDING', 'PROCESSING'] },
        },
      });
      if (outstanding >= MAX_OUTSTANDING_BATCHES_PER_USER) {
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            message: 'Too many pending statement imports. Wait for an existing import to finish.',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      return tx.statementImportBatch.create({
        data: {
          id: randomUUID(),
          userId,
          bankAccountId,
          fileHash,
          format,
          timeZone,
          sourceBytes: buffer,
          status: 'PENDING',
        },
        select: { id: true },
      });
    });

    await this.queue.enqueue(batch.id);
    return { id: batch.id, status: 'PENDING' };
  }

  async listBatches(userId: string, query: PaginationQueryDto) {
    const page = query.page ?? DEFAULT_PAGE;
    const pageSize = Math.min(query.pageSize ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);

    const [total, rows] = await Promise.all([
      this.prisma.statementImportBatch.count({ where: { userId } }),
      this.prisma.statementImportBatch.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          bankAccountId: true,
          timeZone: true,
          createdAt: true,
          status: true,
          revision: true,
          totalRows: true,
          duplicateCount: true,
          skippedCount: true,
          unresolvedCount: true,
          importedCount: true,
          errorMessage: true,
        },
      }),
    ]);

    return {
      items: rows.map(serializeSummary),
      page,
      pageSize,
      total,
    };
  }

  async getBatchDetail(userId: string, batchId: string, query: PaginationQueryDto) {
    const page = query.page ?? DEFAULT_PAGE;
    const pageSize = Math.min(query.pageSize ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);

    const batch = await this.prisma.statementImportBatch.findFirst({
      where: { id: batchId, userId },
      select: {
        id: true,
        bankAccountId: true,
        timeZone: true,
        createdAt: true,
        status: true,
        revision: true,
        totalRows: true,
        duplicateCount: true,
        skippedCount: true,
        unresolvedCount: true,
        importedCount: true,
        errorMessage: true,
      },
    });

    if (!batch) {
      throw new NotFoundException('Statement import batch not found.');
    }

    const [total, items] = await Promise.all([
      this.prisma.statementImportItem.count({ where: { batchId: batch.id, userId } }),
      this.prisma.statementImportItem.findMany({
        where: { batchId: batch.id, userId },
        orderBy: [{ rowNumber: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          rowNumber: true,
          day: true,
          signedAmountCents: true,
          name: true,
          type: true,
          categoryId: true,
          suggestionSource: true,
          duplicate: true,
          skip: true,
          transactionId: true,
        },
      }),
    ]);

    return {
      ...serializeSummary(batch),
      items: items.map(serializeItem),
      page,
      pageSize,
      total,
    };
  }

  async updateItem(
    userId: string,
    batchId: string,
    itemId: string,
    dto: UpdateStatementImportItemDto,
  ) {
    const hasMutation =
      dto.name !== undefined ||
      dto.type !== undefined ||
      dto.categoryId !== undefined ||
      dto.skip !== undefined;

    if (!hasMutation) {
      throw new BadRequestException(
        'At least one of name, type, categoryId, or skip must be provided.',
      );
    }

    let validatedName: string | undefined;
    if (dto.name !== undefined) {
      const check = validateSafeText(dto.name);
      if (!check.ok || check.value === undefined) {
        throw new BadRequestException(check.reason ?? 'Invalid item name.');
      }
      validatedName = check.value;
    }

    return this.prisma.$transaction(async tx => {
      const ownerRows = await tx.$queryRaw<
        Array<{ id: string; deleted_at: Date | null; scheduled_purge_at: Date | null }>
      >`
        SELECT "id", "deleted_at", "scheduled_purge_at"
        FROM "users"
        WHERE "id" = ${userId}::uuid
        FOR UPDATE
      `;
      const owner = ownerRows[0];
      if (!owner) {
        throw new UnauthorizedException('Invalid access token');
      }
      if (owner.deleted_at !== null) {
        throw new ForbiddenException({
          message:
            'Account is scheduled for deletion (read-only mode). Reactivate your account to make changes.',
          code: 'ACCOUNT_PENDING_DELETION',
          scheduledPurgeAt: owner.scheduled_purge_at,
        });
      }

      const batchRows = await tx.$queryRaw<
        Array<{
          id: string;
          status: StatementImportStatus;
          revision: number;
        }>
      >`
        SELECT "id", "status", "revision"
        FROM "statement_import_batches"
        WHERE "id" = ${batchId}::uuid AND "user_id" = ${userId}::uuid
        FOR UPDATE
      `;
      const lockedBatch = batchRows[0];
      if (!lockedBatch) {
        throw new NotFoundException('Statement import batch not found.');
      }

      const item = await tx.statementImportItem.findFirst({
        where: { id: itemId, batchId, userId },
      });
      if (!item) {
        throw new NotFoundException('Statement import item not found.');
      }

      if (lockedBatch.status !== 'READY_FOR_REVIEW') {
        throw new ConflictException({
          statusCode: HttpStatus.CONFLICT,
          code: 'INVALID_STATE',
          message: 'Items can only be edited while the batch is ready for review.',
        });
      }

      if (lockedBatch.revision !== dto.revision) {
        throw new ConflictException({
          statusCode: HttpStatus.CONFLICT,
          code: 'STALE_REVIEW',
          message: 'This batch was modified in another session. Reload before editing.',
        });
      }

      if (item.duplicate) {
        throw new ConflictException({
          statusCode: HttpStatus.CONFLICT,
          code: 'DUPLICATE_ITEM',
          message: 'Duplicate items cannot be edited.',
        });
      }

      const nextType = dto.type ?? item.type;
      const nextName = validatedName ?? item.name;
      const nextSkip = dto.skip ?? item.skip;
      let nextCategoryId = item.categoryId;
      let nextSuggestionSource: StatementImportSuggestionSource = item.suggestionSource;

      if (dto.categoryId !== undefined) {
        if (dto.categoryId === null) {
          nextCategoryId = null;
          nextSuggestionSource = 'NONE';
        } else {
          const category = await tx.category.findFirst({
            where: { id: dto.categoryId, userId },
            select: { id: true, type: true },
          });
          if (!category) {
            throw new NotFoundException('Category not found.');
          }
          if (category.type !== nextType) {
            throw new BadRequestException('Selected category does not match the transaction type.');
          }
          nextCategoryId = category.id;
          nextSuggestionSource = 'MANUAL';
        }
      } else if (dto.type !== undefined && dto.type !== item.type && item.categoryId !== null) {
        const existingCategory = await tx.category.findFirst({
          where: { id: item.categoryId, userId },
          select: { id: true, type: true },
        });
        if (!existingCategory || existingCategory.type !== nextType) {
          nextCategoryId = null;
          nextSuggestionSource = 'NONE';
        }
      }

      const updatedItem = await tx.statementImportItem.update({
        where: { id: item.id },
        data: {
          name: nextName,
          type: nextType,
          categoryId: nextCategoryId,
          suggestionSource: nextSuggestionSource,
          skip: nextSkip,
        },
      });

      const [duplicateCount, skippedCount, unresolvedCount] = await Promise.all([
        tx.statementImportItem.count({
          where: { batchId, userId, duplicate: true },
        }),
        tx.statementImportItem.count({
          where: { batchId, userId, duplicate: false, skip: true },
        }),
        tx.statementImportItem.count({
          where: { batchId, userId, duplicate: false, skip: false, categoryId: null },
        }),
      ]);

      const updatedBatch = await tx.statementImportBatch.update({
        where: { id: batchId },
        data: {
          revision: lockedBatch.revision + 1,
          duplicateCount,
          skippedCount,
          unresolvedCount,
        },
      });

      return {
        item: serializeItem(updatedItem),
        summary: serializeSummary(updatedBatch),
      };
    });
  }

  async commitBatch(
    userId: string,
    batchId: string,
    dto: CommitStatementImportDto,
    auditContext: AuditRequestContext,
  ): Promise<StatementImportSummaryProjection> {
    if (dto.confirm !== true) {
      throw new BadRequestException('Explicit confirm: true is required.');
    }

    // One bounded retry on unique-constraint race across concurrent independent batches
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.executeCommitTransaction(userId, batchId, dto.revision, auditContext);
      } catch (err) {
        if (attempt === 0 && isUniqueConstraintError(err)) {
          continue;
        }
        throw err;
      }
    }

    throw new ConflictException({
      statusCode: HttpStatus.CONFLICT,
      code: 'STALE_REVIEW',
      message: 'Concurrent import conflict. Reload and confirm again.',
    });
  }

  private async executeCommitTransaction(
    userId: string,
    batchId: string,
    expectedRevision: number,
    auditContext: AuditRequestContext,
  ): Promise<StatementImportSummaryProjection> {
    const scopeHint = await this.prisma.statementImportBatch.findFirst({
      where: { id: batchId, userId },
      select: { id: true, bankAccountId: true },
    });
    if (!scopeHint) {
      throw new NotFoundException('Statement import batch not found.');
    }

    return this.prisma.$transaction(async tx => {
      // Lock order: owner -> bankAccount -> batch
      const ownerRows = await tx.$queryRaw<
        Array<{ id: string; deleted_at: Date | null; scheduled_purge_at: Date | null }>
      >`
        SELECT "id", "deleted_at", "scheduled_purge_at"
        FROM "users"
        WHERE "id" = ${userId}::uuid
        FOR UPDATE
      `;
      const owner = ownerRows[0];
      if (!owner) {
        throw new UnauthorizedException('Invalid access token');
      }
      if (owner.deleted_at !== null) {
        throw new ForbiddenException({
          message:
            'Account is scheduled for deletion (read-only mode). Reactivate your account to make changes.',
          code: 'ACCOUNT_PENDING_DELETION',
          scheduledPurgeAt: owner.scheduled_purge_at,
        });
      }

      const accountRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "bank_accounts"
        WHERE "id" = ${scopeHint.bankAccountId}::uuid AND "user_id" = ${userId}::uuid
        FOR UPDATE
      `;
      if (accountRows.length === 0) {
        throw new NotFoundException('Bank account not found.');
      }

      const batchRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "statement_import_batches"
        WHERE "id" = ${batchId}::uuid AND "user_id" = ${userId}::uuid AND "bank_account_id" = ${scopeHint.bankAccountId}::uuid
        FOR UPDATE
      `;
      if (batchRows.length === 0) {
        throw new NotFoundException('Statement import batch not found.');
      }

      const batch = await tx.statementImportBatch.findUnique({
        where: { id: batchId },
      });
      if (!batch) {
        throw new NotFoundException('Statement import batch not found.');
      }

      // Replay of already COMMITTED batch returns stored summary before testing revision
      if (batch.status === 'COMMITTED') {
        return serializeSummary(batch);
      }

      if (batch.status !== 'READY_FOR_REVIEW') {
        throw new ConflictException({
          statusCode: HttpStatus.CONFLICT,
          code: 'INVALID_STATE',
          message: 'Statement import batch is not ready for review.',
        });
      }

      if (batch.revision !== expectedRevision) {
        throw new ConflictException({
          statusCode: HttpStatus.CONFLICT,
          code: 'STALE_REVIEW',
          message: 'Statement import batch has changed. Reload before confirming.',
        });
      }

      const items = await tx.statementImportItem.findMany({
        where: { batchId: batch.id, userId },
        orderBy: [{ rowNumber: 'asc' }],
      });

      const candidateHashes = Array.from(
        new Set(items.filter(i => !i.duplicate).map(i => i.sourceHash)),
      );

      const existingClaims =
        candidateHashes.length > 0
          ? await tx.statementImportItem.findMany({
              where: {
                userId,
                bankAccountId: batch.bankAccountId,
                importFingerprint: { in: candidateHashes },
              },
              select: { importFingerprint: true },
            })
          : [];

      const claimedSet = new Set(
        existingClaims
          .map(c => c.importFingerprint)
          .filter((fp): fp is string => typeof fp === 'string'),
      );

      const seenWinningHashes = new Set<string>();
      const newlyFlaggedDuplicateIds: string[] = [];
      const winners: StatementImportItem[] = [];
      let duplicateCount = 0;
      let skippedCount = 0;

      for (const item of items) {
        if (item.duplicate) {
          duplicateCount += 1;
          continue;
        }
        if (claimedSet.has(item.sourceHash) || seenWinningHashes.has(item.sourceHash)) {
          duplicateCount += 1;
          newlyFlaggedDuplicateIds.push(item.id);
          continue;
        }
        if (item.skip) {
          skippedCount += 1;
          continue;
        }
        seenWinningHashes.add(item.sourceHash);
        winners.push(item);
      }

      // Validate every winner's category inside this transaction
      const winnerCategoryIds = Array.from(
        new Set(
          winners
            .map(w => w.categoryId)
            .filter((cid): cid is string => typeof cid === 'string' && cid.length > 0),
        ),
      );

      if (winners.some(w => !w.categoryId)) {
        throw new ConflictException({
          statusCode: HttpStatus.CONFLICT,
          code: 'CATEGORY_REQUIRED',
          message: 'Every non-skipped item requires a category before importing.',
        });
      }

      if (winnerCategoryIds.length > 0) {
        const categories = await tx.category.findMany({
          where: { userId, id: { in: winnerCategoryIds } },
          select: { id: true, type: true },
        });
        const categoryTypeById = new Map(categories.map(c => [c.id, c.type]));
        for (const winner of winners) {
          const catType = winner.categoryId ? categoryTypeById.get(winner.categoryId) : undefined;
          if (!catType || catType !== winner.type) {
            throw new ConflictException({
              statusCode: HttpStatus.CONFLICT,
              code: 'CATEGORY_REQUIRED',
              message: 'One or more selected categories are missing or incompatible.',
            });
          }
        }
      }

      if (newlyFlaggedDuplicateIds.length > 0) {
        await tx.statementImportItem.updateMany({
          where: { id: { in: newlyFlaggedDuplicateIds } },
          data: {
            duplicate: true,
            skip: false,
            categoryId: null,
            suggestionSource: 'NONE',
          },
        });
      }

      if (winners.length > 0) {
        const formatter = calendarFormatter(batch.timeZone);
        const transactionsToCreate: Prisma.TransactionCreateManyInput[] = [];
        const winnerAssignments: Array<{
          itemId: string;
          sourceHash: string;
          transactionId: string;
          type: TransactionType;
        }> = [];

        for (const winner of winners) {
          const transactionId = randomUUID();
          const date = assertLocalDayRoundTrip(winner.day, formatter, winner.rowNumber);
          const value = Math.abs(winner.signedAmountCents) / 100;

          transactionsToCreate.push({
            id: transactionId,
            userId,
            bankAccountId: batch.bankAccountId,
            categoryId: winner.categoryId,
            name: winner.name,
            value,
            date,
            type: winner.type,
          });

          winnerAssignments.push({
            itemId: winner.id,
            sourceHash: winner.sourceHash,
            transactionId,
            type: winner.type,
          });
        }

        await tx.transaction.createMany({ data: transactionsToCreate });

        for (const assignment of winnerAssignments) {
          await tx.statementImportItem.update({
            where: { id: assignment.itemId },
            data: {
              importFingerprint: assignment.sourceHash,
              transactionId: assignment.transactionId,
            },
          });
        }

        for (const assignment of winnerAssignments) {
          await this.auditLog.record(
            {
              userId,
              action: 'TRANSACTION_CREATED',
              outcome: 'SUCCESS',
              resourceType: 'transaction',
              resourceId: assignment.transactionId,
              clientIp: auditContext.clientIp,
              userAgent: auditContext.userAgent,
              metadata: { transactionType: assignment.type },
            },
            tx,
          );
        }
      }

      await this.auditLog.record(
        {
          userId,
          action: 'STATEMENT_IMPORT_COMMITTED',
          outcome: 'SUCCESS',
          resourceType: 'statement_import_batch',
          resourceId: batch.id,
          clientIp: auditContext.clientIp,
          userAgent: auditContext.userAgent,
          metadata: { transactionsCount: winners.length },
        },
        tx,
      );

      const committedBatch = await tx.statementImportBatch.update({
        where: { id: batch.id },
        data: {
          status: 'COMMITTED',
          duplicateCount,
          skippedCount,
          unresolvedCount: 0,
          importedCount: winners.length,
          sourceBytes: null,
        },
      });

      return serializeSummary(committedBatch);
    });
  }
}
