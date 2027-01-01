import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createIntegrationApp } from '../../../test/create-integration-app';
import { sha256Hex } from './statement-identity';
import {
  ABANDONED_RETENTION_MS,
  STAGING_EXPIRY_MS,
  StatementImportProcessor,
} from './statement-import.processor';
import { createStatementTestUser, waitForBatchStatus } from './statement-test-helpers';

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

describe.runIf(hasDb)('statement-lifecycle', () => {
  let integration: Awaited<ReturnType<typeof createIntegrationApp>>;
  const userIds: string[] = [];

  beforeAll(async () => {
    integration = await createIntegrationApp();
  });

  afterAll(async () => {
    if (userIds.length > 0) {
      await integration.prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await integration.close();
  });

  function http() {
    return request(integration.app.getHttpServer());
  }

  it('expires private staging', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);
    const processor = integration.app.get(StatementImportProcessor);

    const now = new Date('2026-12-31T12:00:00.000Z');
    const expiredBatch = await integration.prisma.statementImportBatch.create({
      data: {
        id: randomUUID(),
        userId: owner.id,
        bankAccountId: owner.accountId,
        fileHash: sha256Hex(Buffer.from('old')),
        format: 'CSV',
        timeZone: 'America/Sao_Paulo',
        sourceBytes: Buffer.from('date,description,amount\n2026-12-01,Secret,-1.00\n'),
        status: 'PENDING',
        createdAt: new Date(now.getTime() - STAGING_EXPIRY_MS - 1_000),
      },
    });

    const abandonedReady = await integration.prisma.statementImportBatch.create({
      data: {
        id: randomUUID(),
        userId: owner.id,
        bankAccountId: owner.accountId,
        fileHash: sha256Hex(Buffer.from('abandoned')),
        format: 'CSV',
        timeZone: 'America/Sao_Paulo',
        status: 'READY_FOR_REVIEW',
        createdAt: new Date(now.getTime() - ABANDONED_RETENTION_MS - 1_000),
      },
    });

    const keptReady = await integration.prisma.statementImportBatch.create({
      data: {
        id: randomUUID(),
        userId: owner.id,
        bankAccountId: owner.accountId,
        fileHash: sha256Hex(Buffer.from('kept')),
        format: 'CSV',
        timeZone: 'America/Sao_Paulo',
        status: 'READY_FOR_REVIEW',
        createdAt: new Date(now.getTime() - ABANDONED_RETENTION_MS + 60_000),
      },
    });

    await processor.runCleanupPass(now);

    const expRow = await integration.prisma.statementImportBatch.findUnique({
      where: { id: expiredBatch.id },
    });
    expect(expRow?.status).toBe('FAILED');
    expect(expRow?.errorMessage).toBe('EXPIRED');
    expect(expRow?.sourceBytes).toBeNull();

    expect(
      await integration.prisma.statementImportBatch.findUnique({ where: { id: abandonedReady.id } }),
    ).toBeNull();
    expect(
      await integration.prisma.statementImportBatch.findUnique({ where: { id: keptReady.id } }),
    ).not.toBeNull();

    // Pending deletion during processing -> ACCOUNT_INACTIVE and bytes cleared
    const graceOwner = await createStatementTestUser(integration.prisma, integration.app, {
      deletedAt: new Date(),
      scheduledPurgeAt: new Date(Date.now() + 86_400_000),
    });
    userIds.push(graceOwner.id);
    const graceBatch = await integration.prisma.statementImportBatch.create({
      data: {
        id: randomUUID(),
        userId: graceOwner.id,
        bankAccountId: graceOwner.accountId,
        fileHash: sha256Hex(Buffer.from('grace')),
        format: 'CSV',
        timeZone: 'America/Sao_Paulo',
        sourceBytes: Buffer.from('date,description,amount\n2026-12-01,Secret,-1.00\n'),
        status: 'PENDING',
      },
    });
    await processor.processBatch(graceBatch.id);
    const graceUpdated = await integration.prisma.statementImportBatch.findUnique({
      where: { id: graceBatch.id },
    });
    expect(graceUpdated?.status).toBe('FAILED');
    expect(graceUpdated?.errorMessage).toBe('ACCOUNT_INACTIVE');
    expect(graceUpdated?.sourceBytes).toBeNull();
  });

  it('retains claims until cascade', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);

    const csv = Buffer.from('date,description,amount\n2026-12-01,Mercado,-19.90\n', 'utf8');
    const up1 = await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', csv, { filename: 'del.csv', contentType: 'text/csv' })
      .expect(202);
    await waitForBatchStatus(integration.prisma, up1.body.id, ['READY_FOR_REVIEW']);

    await http()
      .post(`/imports/statements/${up1.body.id}/commit`)
      .set('Authorization', owner.token)
      .send({ confirm: true, revision: 0 })
      .expect(200);

    // Delete the posted transaction -> item link becomes null, claim remains, reimport adds 0
    const tx = await integration.prisma.transaction.findFirst({ where: { userId: owner.id } });
    expect(tx).not.toBeNull();
    await integration.prisma.transaction.delete({ where: { id: tx!.id } });

    const item = await integration.prisma.statementImportItem.findFirst({
      where: { batchId: up1.body.id },
    });
    expect(item?.transactionId).toBeNull();
    expect(item?.importFingerprint).toBe(item?.sourceHash);

    const up2 = await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', csv, { filename: 'del2.csv', contentType: 'text/csv' })
      .expect(202);
    await waitForBatchStatus(integration.prisma, up2.body.id, ['READY_FOR_REVIEW']);
    const c2 = await http()
      .post(`/imports/statements/${up2.body.id}/commit`)
      .set('Authorization', owner.token)
      .send({ confirm: true, revision: 0 })
      .expect(200);
    expect(c2.body.importedCount).toBe(0);
    expect(c2.body.duplicateCount).toBe(1);

    // Purging user cascades batches/items while audit survives with null userId
    await integration.prisma.user.delete({ where: { id: owner.id } });
    expect(
      await integration.prisma.statementImportBatch.count({ where: { userId: owner.id } }),
    ).toBe(0);
    const survivedAudit = await integration.prisma.auditLog.findFirst({
      where: { action: 'STATEMENT_IMPORT_COMMITTED', resourceId: up1.body.id },
    });
    expect(survivedAudit).not.toBeNull();
    expect(survivedAudit?.userId).toBeNull();
  });
});
