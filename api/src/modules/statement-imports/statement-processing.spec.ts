import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createIntegrationApp } from '../../../test/create-integration-app';
import { sha256Hex } from './statement-identity';
import {
  LEASE_DURATION_MS,
  StatementImportProcessor,
} from './statement-import.processor';
import { createStatementTestUser } from './statement-test-helpers';

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

describe.runIf(hasDb)('statement-processing', () => {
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

  it('rejects whole malformed statements', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);
    const processor = integration.app.get(StatementImportProcessor);

    const cases: Array<{ format: 'CSV' | 'OFX'; content: string; expectedCode: string }> = [
      { format: 'CSV', content: 'date,description,amount\n', expectedCode: 'INVALID_STATEMENT' },
      {
        format: 'CSV',
        content:
          'date,description,amount\n' +
          Array.from({ length: 1001 }, (_, i) => `2026-12-01,Row ${i},-1.00`).join('\n'),
        expectedCode: 'ROW_LIMIT',
      },
      {
        format: 'CSV',
        content: 'date,description,amount\n2026-12-01,Valid,-1.00\n2026-12-01,"Broken,-2.00\n',
        expectedCode: 'INVALID_STATEMENT',
      },
      {
        format: 'CSV',
        content: 'date,description,amount\n2026-12-01,Valid,-1.00\n2026-12-01,Too,Many,Cols\n',
        expectedCode: 'INVALID_STATEMENT',
      },
      {
        format: 'CSV',
        content: 'date,description,amount\n2026-12-01,Valid,-1.00\n2026-02-30,BadDay,-2.00\n',
        expectedCode: 'INVALID_STATEMENT',
      },
      {
        format: 'CSV',
        content: `date,description,amount\n2026-12-01,Valid,-1.00\n2026-12-01,${'X'.repeat(201)},-2.00\n`,
        expectedCode: 'INVALID_STATEMENT',
      },
      {
        format: 'CSV',
        content: 'date,description,amount\n2026-12-01,Valid,-1.00\n2026-12-01,Zero,0.00\n',
        expectedCode: 'INVALID_STATEMENT',
      },
      {
        format: 'CSV',
        content: 'date,description,amount\n2026-12-01,Valid,-1.00\n2026-12-01,Exp,1e2\n',
        expectedCode: 'INVALID_STATEMENT',
      },
      {
        format: 'CSV',
        content: 'date,description,amount\n2026-12-01,Valid,-1.00\n2026-12-01,ThirdDec,-1.234\n',
        expectedCode: 'INVALID_STATEMENT',
      },
      {
        format: 'CSV',
        content: 'date,description,amount\n2026-12-01,Valid,-1.00\n2026-12-01,Overflow,21474836.48\n',
        expectedCode: 'INVALID_STATEMENT',
      },
      {
        format: 'OFX',
        content:
          '<?xml version="1.0"?><OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD</CURDEF><BANKTRANLIST><STMTTRN><DTPOSTED>20261201</DTPOSTED><TRNAMT>-1.00</TRNAMT><NAME>Ok</NAME></STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
        expectedCode: 'INVALID_STATEMENT',
      },
    ];

    for (const c of cases) {
      const buf = Buffer.from(c.content, 'utf8');
      const batch = await integration.prisma.statementImportBatch.create({
        data: {
          id: randomUUID(),
          userId: owner.id,
          bankAccountId: owner.accountId,
          fileHash: sha256Hex(buf),
          format: c.format,
          timeZone: 'America/Sao_Paulo',
          sourceBytes: buf,
          status: 'PENDING',
        },
      });
      await processor.processBatch(batch.id);
      const updated = await integration.prisma.statementImportBatch.findUnique({
        where: { id: batch.id },
      });
      const itemCount = await integration.prisma.statementImportItem.count({
        where: { batchId: batch.id },
      });
      expect(updated?.status).toBe('FAILED');
      expect(updated?.errorMessage).toBe(c.expectedCode);
      expect(updated?.sourceBytes).toBeNull();
      expect(itemCount).toBe(0);
    }

    const txCount = await integration.prisma.transaction.count({ where: { userId: owner.id } });
    expect(txCount).toBe(0);
  });

  it('fences stale workers', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);
    const processor = integration.app.get(StatementImportProcessor);

    const buf = Buffer.from('date,description,amount\n2026-12-01,Mercado,-10.00\n', 'utf8');
    const batch = await integration.prisma.statementImportBatch.create({
      data: {
        id: randomUUID(),
        userId: owner.id,
        bankAccountId: owner.accountId,
        fileHash: sha256Hex(buf),
        format: 'CSV',
        timeZone: 'America/Sao_Paulo',
        sourceBytes: buf,
        status: 'PENDING',
      },
    });

    const t0 = new Date('2026-12-01T10:00:00.000Z');
    const tExpired = new Date(t0.getTime() + LEASE_DURATION_MS + 1_000);

    let releaseWorker1!: () => void;
    const worker1Paused = new Promise<void>(resolve => {
      releaseWorker1 = resolve;
    });
    let worker1Entered!: () => void;
    const worker1EnteredPromise = new Promise<void>(resolve => {
      worker1Entered = resolve;
    });

    let firstCall = true;
    processor.setHooks({
      beforePublish: async () => {
        if (firstCall) {
          firstCall = false;
          worker1Entered();
          await worker1Paused;
        }
      },
    });

    try {
      const p1 = processor.processBatch(batch.id, t0);
      await worker1EnteredPromise;

      // Worker 2 reclaims after lease expires and publishes cleanly
      await processor.processBatch(batch.id, tExpired);
      const afterW2 = await integration.prisma.statementImportBatch.findUnique({
        where: { id: batch.id },
      });
      expect(afterW2?.status).toBe('READY_FOR_REVIEW');

      // Release stale Worker 1 — must be fenced and not duplicate items
      releaseWorker1();
      await p1;

      const items = await integration.prisma.statementImportItem.findMany({
        where: { batchId: batch.id },
      });
      expect(items).toHaveLength(1);
    } finally {
      processor.setHooks({});
    }
  });

  it('exhausts three claims', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);
    const processor = integration.app.get(StatementImportProcessor);

    const buf = Buffer.from('date,description,amount\n2026-12-01,Mercado,-10.00\n', 'utf8');
    const batch = await integration.prisma.statementImportBatch.create({
      data: {
        id: randomUUID(),
        userId: owner.id,
        bankAccountId: owner.accountId,
        fileHash: sha256Hex(buf),
        format: 'CSV',
        timeZone: 'America/Sao_Paulo',
        sourceBytes: buf,
        status: 'PENDING',
      },
    });

    processor.setHooks({
      afterClaim: async () => {
        throw new Error('transient-db-glitch');
      },
    });

    try {
      await processor.processBatch(batch.id);
      let state = await integration.prisma.statementImportBatch.findUnique({ where: { id: batch.id } });
      expect(state?.status).toBe('PENDING');
      expect(state?.attempts).toBe(1);

      await processor.processBatch(batch.id);
      state = await integration.prisma.statementImportBatch.findUnique({ where: { id: batch.id } });
      expect(state?.status).toBe('PENDING');
      expect(state?.attempts).toBe(2);

      await processor.processBatch(batch.id);
      state = await integration.prisma.statementImportBatch.findUnique({ where: { id: batch.id } });
      expect(state?.status).toBe('FAILED');
      expect(state?.errorMessage).toBe('PROCESSING_FAILED');
      expect(state?.attempts).toBe(3);
      expect(state?.sourceBytes).toBeNull();

      // Fourth delivery is a no-op
      await processor.processBatch(batch.id);
      state = await integration.prisma.statementImportBatch.findUnique({ where: { id: batch.id } });
      expect(state?.attempts).toBe(3);
    } finally {
      processor.setHooks({});
    }
  });
});
