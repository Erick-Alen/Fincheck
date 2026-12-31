import { Injectable, Logger, Optional } from '@nestjs/common';
import type { StatementImportFormat, StatementImportStatus } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from 'src/shared/database/prisma.service';
import {
  suggestCategoriesByKeywords,
  suggestCategoriesWithOllama,
} from './statement-categorizer';
import { computeBatchRowIdentities } from './statement-identity';
import {
  resolveStatementImportConfig,
  type StatementImportRuntimeConfig,
} from './statement-import.config';
import { parseStatementBuffer } from './statement-parser';
import { StatementParseError } from './statement-safety';

export const LEASE_DURATION_MS = 120_000;
export const MAX_PROCESSING_ATTEMPTS = 3;
export const RECOVERY_SCAN_LIMIT = 50;
export const STAGING_EXPIRY_MS = 24 * 60 * 60 * 1000;
export const ABANDONED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

interface ClaimedBatch {
  id: string;
  userId: string;
  bankAccountId: string;
  format: StatementImportFormat;
  timeZone: string;
  sourceBytes: Buffer | null;
  attempts: number;
  leaseToken: string;
}

export interface StatementImportProcessorHooks {
  afterClaim?: (batch: ClaimedBatch) => Promise<void>;
  beforePublish?: (batch: ClaimedBatch) => Promise<void>;
  fetchImpl?: typeof fetch;
}

@Injectable()
export class StatementImportProcessor {
  private readonly logger = new Logger(StatementImportProcessor.name);
  private hooks: StatementImportProcessorHooks = {};

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly configOverride?: StatementImportRuntimeConfig,
  ) {}

  setHooks(hooks: StatementImportProcessorHooks): void {
    this.hooks = hooks;
  }

  private getConfig(): StatementImportRuntimeConfig {
    return this.configOverride ?? resolveStatementImportConfig(process.env);
  }

  async processBatch(batchId: string, now: Date = new Date()): Promise<void> {
    const claimed = await this.claimBatch(batchId, now);
    if (!claimed) {
      return;
    }

    try {
      await this.hooks.afterClaim?.(claimed);

      if (!claimed.sourceBytes || claimed.sourceBytes.length === 0) {
        await this.failClaimedBatch(claimed.id, claimed.leaseToken, 'PROCESSING_FAILED');
        return;
      }

      let parsedRows;
      try {
        parsedRows = parseStatementBuffer(
          Buffer.from(claimed.sourceBytes),
          claimed.format,
          claimed.timeZone,
        );
      } catch (err) {
        if (err instanceof StatementParseError) {
          await this.failClaimedBatch(claimed.id, claimed.leaseToken, err.code);
          return;
        }
        throw err;
      }

      const identities = computeBatchRowIdentities(
        claimed.userId,
        claimed.bankAccountId,
        parsedRows.map(row => ({
          day: row.day,
          signedAmountCents: row.signedAmountCents,
          description: row.description,
          fitId: row.fitId,
        })),
      );

      const uniqueHashes = Array.from(new Set(identities.map(id => id.sourceHash)));

      const [existingClaims, ownedCategories] = await Promise.all([
        this.prisma.statementImportItem.findMany({
          where: {
            userId: claimed.userId,
            bankAccountId: claimed.bankAccountId,
            importFingerprint: { in: uniqueHashes },
          },
          select: { importFingerprint: true },
        }),
        this.prisma.category.findMany({
          where: { userId: claimed.userId },
          select: { id: true, name: true, icon: true, type: true },
        }),
      ]);

      const committedHashes = new Set(
        existingClaims
          .map(row => row.importFingerprint)
          .filter((fp): fp is string => typeof fp === 'string'),
      );

      const categorizableRows = parsedRows.map((row, idx) => ({
        rowNumber: row.rowNumber,
        description: row.description,
        type: row.type,
        duplicate: identities[idx].inFileDuplicate || committedHashes.has(identities[idx].sourceHash),
      }));

      const suggestions = suggestCategoriesByKeywords(categorizableRows, ownedCategories);

      const config = this.getConfig();
      if (config.llmMode === 'ollama' && config.ollamaUrl && config.ollamaModel) {
        const unmatched = categorizableRows.filter(
          row => !row.duplicate && !suggestions.get(row.rowNumber)?.categoryId,
        );
        if (unmatched.length > 0) {
          const llmSuggestions = await suggestCategoriesWithOllama(unmatched, ownedCategories, {
            url: config.ollamaUrl,
            model: config.ollamaModel,
            fetchImpl: this.hooks.fetchImpl,
          });
          for (const [rowNumber, suggestion] of llmSuggestions.entries()) {
            suggestions.set(rowNumber, suggestion);
          }
        }
      }

      await this.hooks.beforePublish?.(claimed);

      const stagedItems = parsedRows.map((row, idx) => {
        const duplicate = categorizableRows[idx].duplicate;
        const suggestion = duplicate
          ? { categoryId: null, suggestionSource: 'NONE' as const }
          : (suggestions.get(row.rowNumber) ?? {
              categoryId: null,
              suggestionSource: 'NONE' as const,
            });

        return {
          id: randomUUID(),
          batchId: claimed.id,
          userId: claimed.userId,
          bankAccountId: claimed.bankAccountId,
          rowNumber: row.rowNumber,
          day: row.day,
          signedAmountCents: row.signedAmountCents,
          sourceHash: identities[idx].sourceHash,
          importFingerprint: null,
          name: row.description,
          type: row.type,
          categoryId: suggestion.categoryId,
          suggestionSource: suggestion.suggestionSource,
          skip: false,
          duplicate,
          transactionId: null,
        };
      });

      const duplicateCount = stagedItems.filter(i => i.duplicate).length;
      const unresolvedCount = stagedItems.filter(i => !i.duplicate && !i.categoryId).length;

      await this.prisma.$transaction(async tx => {
        const ownerRows = await tx.$queryRaw<Array<{ id: string; deleted_at: Date | null }>>`
          SELECT "id", "deleted_at"
          FROM "users"
          WHERE "id" = ${claimed.userId}::uuid
          FOR UPDATE
        `;
        const batchRows = await tx.$queryRaw<
          Array<{ id: string; status: StatementImportStatus; lease_token: string | null }>
        >`
          SELECT "id", "status", "lease_token"
          FROM "statement_import_batches"
          WHERE "id" = ${claimed.id}::uuid
          FOR UPDATE
        `;

        const batchRow = batchRows[0];
        if (
          !batchRow ||
          batchRow.status !== 'PROCESSING' ||
          batchRow.lease_token !== claimed.leaseToken
        ) {
          // Stale lease or batch already finalized — fence cleanly.
          return;
        }

        const ownerRow = ownerRows[0];
        if (!ownerRow || ownerRow.deleted_at !== null) {
          await tx.statementImportBatch.update({
            where: { id: claimed.id },
            data: {
              status: 'FAILED',
              errorMessage: 'ACCOUNT_INACTIVE',
              sourceBytes: null,
              leaseToken: null,
              leaseUntil: null,
            },
          });
          return;
        }

        await tx.statementImportItem.createMany({ data: stagedItems });
        await tx.statementImportBatch.update({
          where: { id: claimed.id },
          data: {
            status: 'READY_FOR_REVIEW',
            sourceBytes: null,
            leaseToken: null,
            leaseUntil: null,
            errorMessage: null,
            totalRows: stagedItems.length,
            duplicateCount,
            skippedCount: 0,
            unresolvedCount,
            importedCount: 0,
          },
        });
      });
    } catch (err) {
      this.logger.warn(
        JSON.stringify({
          event: 'statement_import_processing_error',
          batchId: claimed.id,
          attempts: claimed.attempts,
          errorName: err instanceof Error ? err.name : 'ProcessingError',
        }),
      );
      await this.releaseOrFailClaimedBatch(claimed.id, claimed.leaseToken, claimed.attempts);
    }
  }

  private async claimBatch(batchId: string, now: Date): Promise<ClaimedBatch | null> {
    return this.prisma.$transaction(async tx => {
      const batchRows = await tx.$queryRaw<
        Array<{
          id: string;
          user_id: string;
          bank_account_id: string;
          format: StatementImportFormat;
          time_zone: string;
          source_bytes: Buffer | null;
          status: StatementImportStatus;
          attempts: number;
          lease_until: Date | null;
        }>
      >`
        SELECT "id", "user_id", "bank_account_id", "format", "time_zone", "source_bytes", "status", "attempts", "lease_until"
        FROM "statement_import_batches"
        WHERE "id" = ${batchId}::uuid
        FOR UPDATE
      `;

      const row = batchRows[0];
      if (!row) {
        return null;
      }

      if (
        row.status === 'READY_FOR_REVIEW' ||
        row.status === 'COMMITTED' ||
        row.status === 'FAILED'
      ) {
        return null;
      }

      if (row.status === 'PROCESSING' && row.lease_until && row.lease_until.getTime() > now.getTime()) {
        return null;
      }

      const ownerRows = await tx.$queryRaw<Array<{ id: string; deleted_at: Date | null }>>`
        SELECT "id", "deleted_at"
        FROM "users"
        WHERE "id" = ${row.user_id}::uuid
      `;
      const owner = ownerRows[0];
      if (!owner || owner.deleted_at !== null) {
        await tx.statementImportBatch.update({
          where: { id: row.id },
          data: {
            status: 'FAILED',
            errorMessage: 'ACCOUNT_INACTIVE',
            sourceBytes: null,
            leaseToken: null,
            leaseUntil: null,
          },
        });
        return null;
      }

      if (row.attempts >= MAX_PROCESSING_ATTEMPTS) {
        await tx.statementImportBatch.update({
          where: { id: row.id },
          data: {
            status: 'FAILED',
            errorMessage: 'PROCESSING_FAILED',
            sourceBytes: null,
            leaseToken: null,
            leaseUntil: null,
          },
        });
        return null;
      }

      const leaseToken = randomUUID();
      const leaseUntil = new Date(now.getTime() + LEASE_DURATION_MS);
      const nextAttempts = row.attempts + 1;

      await tx.statementImportBatch.update({
        where: { id: row.id },
        data: {
          status: 'PROCESSING',
          attempts: nextAttempts,
          leaseToken,
          leaseUntil,
        },
      });

      return {
        id: row.id,
        userId: row.user_id,
        bankAccountId: row.bank_account_id,
        format: row.format,
        timeZone: row.time_zone,
        sourceBytes: row.source_bytes ? Buffer.from(row.source_bytes) : null,
        attempts: nextAttempts,
        leaseToken,
      };
    });
  }

  private async failClaimedBatch(
    batchId: string,
    leaseToken: string,
    errorMessage: string,
  ): Promise<void> {
    await this.prisma.statementImportBatch.updateMany({
      where: {
        id: batchId,
        status: 'PROCESSING',
        leaseToken,
      },
      data: {
        status: 'FAILED',
        errorMessage,
        sourceBytes: null,
        leaseToken: null,
        leaseUntil: null,
      },
    });
  }

  private async releaseOrFailClaimedBatch(
    batchId: string,
    leaseToken: string,
    attempts: number,
  ): Promise<void> {
    if (attempts >= MAX_PROCESSING_ATTEMPTS) {
      await this.failClaimedBatch(batchId, leaseToken, 'PROCESSING_FAILED');
      return;
    }

    await this.prisma.statementImportBatch.updateMany({
      where: {
        id: batchId,
        status: 'PROCESSING',
        leaseToken,
      },
      data: {
        status: 'PENDING',
        leaseToken: null,
        leaseUntil: null,
      },
    });
  }

  async findRecoverableBatchIds(now: Date = new Date()): Promise<string[]> {
    // First fail any expired PROCESSING batches that have already exhausted attempts
    await this.prisma.statementImportBatch.updateMany({
      where: {
        status: 'PROCESSING',
        leaseUntil: { lte: now },
        attempts: { gte: MAX_PROCESSING_ATTEMPTS },
      },
      data: {
        status: 'FAILED',
        errorMessage: 'PROCESSING_FAILED',
        sourceBytes: null,
        leaseToken: null,
        leaseUntil: null,
      },
    });

    const batches = await this.prisma.statementImportBatch.findMany({
      where: {
        OR: [
          { status: 'PENDING' },
          {
            status: 'PROCESSING',
            leaseUntil: { lte: now },
            attempts: { lt: MAX_PROCESSING_ATTEMPTS },
          },
        ],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: RECOVERY_SCAN_LIMIT,
      select: { id: true },
    });

    return batches.map(b => b.id);
  }

  async runCleanupPass(now: Date = new Date()): Promise<{
    expiredCount: number;
    purgedCount: number;
  }> {
    const expiryCutoff = new Date(now.getTime() - STAGING_EXPIRY_MS);
    const expiredResult = await this.prisma.statementImportBatch.updateMany({
      where: {
        status: { in: ['PENDING', 'PROCESSING'] },
        createdAt: { lte: expiryCutoff },
      },
      data: {
        status: 'FAILED',
        errorMessage: 'EXPIRED',
        sourceBytes: null,
        leaseToken: null,
        leaseUntil: null,
      },
    });

    // Ensure no terminal or ready batch retains raw sourceBytes
    await this.prisma.statementImportBatch.updateMany({
      where: {
        status: { in: ['READY_FOR_REVIEW', 'COMMITTED', 'FAILED'] },
        sourceBytes: { not: null },
      },
      data: {
        sourceBytes: null,
      },
    });

    const retentionCutoff = new Date(now.getTime() - ABANDONED_RETENTION_MS);
    const purgedResult = await this.prisma.statementImportBatch.deleteMany({
      where: {
        status: { in: ['READY_FOR_REVIEW', 'FAILED'] },
        createdAt: { lte: retentionCutoff },
      },
    });

    return {
      expiredCount: expiredResult.count,
      purgedCount: purgedResult.count,
    };
  }
}
