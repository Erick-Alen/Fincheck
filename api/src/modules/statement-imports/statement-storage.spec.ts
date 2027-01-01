import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createIntegrationApp } from '../../../test/create-integration-app';
import { hashFitIdV1, sha256Hex } from './statement-identity';
import { createStatementTestUser } from './statement-test-helpers';

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

describe.runIf(hasDb)('statement-storage', () => {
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

  it('enforces scoped claims', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);

    const secondAccount = await integration.prisma.bankAccount.create({
      data: {
        userId: owner.id,
        name: 'Savings',
        initialBalance: 0,
        type: 'INVESTMENT',
        color: '#000000',
      },
    });

    const batch1 = await integration.prisma.statementImportBatch.create({
      data: {
        userId: owner.id,
        bankAccountId: owner.accountId,
        fileHash: sha256Hex(Buffer.from('a')),
        format: 'CSV',
        timeZone: 'America/Sao_Paulo',
        status: 'READY_FOR_REVIEW',
      },
    });
    const batch2 = await integration.prisma.statementImportBatch.create({
      data: {
        userId: owner.id,
        bankAccountId: owner.accountId,
        fileHash: sha256Hex(Buffer.from('b')),
        format: 'CSV',
        timeZone: 'America/Sao_Paulo',
        status: 'READY_FOR_REVIEW',
      },
    });
    const batchOtherAccount = await integration.prisma.statementImportBatch.create({
      data: {
        userId: owner.id,
        bankAccountId: secondAccount.id,
        fileHash: sha256Hex(Buffer.from('c')),
        format: 'CSV',
        timeZone: 'America/Sao_Paulo',
        status: 'READY_FOR_REVIEW',
      },
    });

    const hashA = hashFitIdV1(owner.id, owner.accountId, 'FIT-A');

    // Accepts two null claims in the same scope
    const item1 = await integration.prisma.statementImportItem.create({
      data: {
        batchId: batch1.id,
        userId: owner.id,
        bankAccountId: owner.accountId,
        rowNumber: 1,
        day: '2026-12-01',
        signedAmountCents: -1000,
        sourceHash: hashA,
        importFingerprint: null,
        name: 'Row 1',
        type: 'OUTCOME',
      },
    });
    const item2 = await integration.prisma.statementImportItem.create({
      data: {
        batchId: batch2.id,
        userId: owner.id,
        bankAccountId: owner.accountId,
        rowNumber: 1,
        day: '2026-12-01',
        signedAmountCents: -1000,
        sourceHash: hashA,
        importFingerprint: null,
        name: 'Row 1 dup preview',
        type: 'OUTCOME',
      },
    });

    // Claim first non-null fingerprint succeeds
    await integration.prisma.statementImportItem.update({
      where: { id: item1.id },
      data: { importFingerprint: hashA },
    });

    // Second non-null claim in same (userId, bankAccountId, importFingerprint) fails
    await expect(
      integration.prisma.statementImportItem.update({
        where: { id: item2.id },
        data: { importFingerprint: hashA },
      }),
    ).rejects.toThrow();

    // Same fingerprint in another account succeeds
    await expect(
      integration.prisma.statementImportItem.create({
        data: {
          batchId: batchOtherAccount.id,
          userId: owner.id,
          bankAccountId: secondAccount.id,
          rowNumber: 1,
          day: '2026-12-01',
          signedAmountCents: -1000,
          sourceHash: hashA,
          importFingerprint: hashA,
          name: 'Other account',
          type: 'OUTCOME',
        },
      }),
    ).resolves.toBeTruthy();

    // Rejects inconsistent batch scope (composite FK)
    await expect(
      integration.prisma.statementImportItem.create({
        data: {
          batchId: batch1.id,
          userId: owner.id,
          bankAccountId: secondAccount.id,
          rowNumber: 2,
          day: '2026-12-01',
          signedAmountCents: -1000,
          sourceHash: hashA,
          name: 'Wrong scope',
          type: 'OUTCOME',
        },
      }),
    ).rejects.toThrow();

    // Rejects mismatched importFingerprint != sourceHash (CHECK constraint)
    await expect(
      integration.prisma.statementImportItem.create({
        data: {
          batchId: batch1.id,
          userId: owner.id,
          bankAccountId: owner.accountId,
          rowNumber: 3,
          day: '2026-12-01',
          signedAmountCents: -1000,
          sourceHash: hashA,
          importFingerprint: '0'.repeat(64),
          name: 'Mismatched hash',
          type: 'OUTCOME',
        },
      }),
    ).rejects.toThrow();

    // Rejects repeated rowNumber in same batch
    await expect(
      integration.prisma.statementImportItem.create({
        data: {
          batchId: batch1.id,
          userId: owner.id,
          bankAccountId: owner.accountId,
          rowNumber: 1,
          day: '2026-12-01',
          signedAmountCents: -1000,
          sourceHash: hashFitIdV1(owner.id, owner.accountId, 'FIT-B'),
          name: 'Dup rowNumber',
          type: 'OUTCOME',
        },
      }),
    ).rejects.toThrow();

    // Rejects repeated non-null transactionId
    const tx = await integration.prisma.transaction.create({
      data: {
        id: randomUUID(),
        userId: owner.id,
        bankAccountId: owner.accountId,
        categoryId: owner.groceriesCategoryId,
        name: 'Tx',
        value: 10,
        date: new Date('2026-12-01T03:00:00Z'),
        type: 'OUTCOME',
      },
    });
    await integration.prisma.statementImportItem.update({
      where: { id: item1.id },
      data: { transactionId: tx.id },
    });
    await expect(
      integration.prisma.statementImportItem.update({
        where: { id: item2.id },
        data: { transactionId: tx.id },
      }),
    ).rejects.toThrow();
  });
});
