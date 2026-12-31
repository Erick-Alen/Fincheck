import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createIntegrationApp } from '../../../test/create-integration-app';
import { AuditLogService } from '../audit-log/audit-log.service';
import { createStatementTestUser, waitForBatchStatus } from './statement-test-helpers';

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

describe.runIf(hasDb)('statement-commit', () => {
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

  it('requires current complete confirmation', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);

    const upload = await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', Buffer.from('date,description,amount\n2026-12-01,Unknown Merchant,-15.00\n'), {
        filename: 'unassigned.csv',
        contentType: 'text/csv',
      })
      .expect(202);
    await waitForBatchStatus(integration.prisma, upload.body.id, ['READY_FOR_REVIEW']);

    // confirm !== true -> 400
    await http()
      .post(`/imports/statements/${upload.body.id}/commit`)
      .set('Authorization', owner.token)
      .send({ confirm: false, revision: 0 })
      .expect(400);

    // Stale revision -> 409 STALE_REVIEW
    const stale = await http()
      .post(`/imports/statements/${upload.body.id}/commit`)
      .set('Authorization', owner.token)
      .send({ confirm: true, revision: 99 })
      .expect(409);
    expect(stale.body.code).toBe('STALE_REVIEW');

    // Unassigned category -> 409 CATEGORY_REQUIRED
    const missingCat = await http()
      .post(`/imports/statements/${upload.body.id}/commit`)
      .set('Authorization', owner.token)
      .send({ confirm: true, revision: 0 })
      .expect(409);
    expect(missingCat.body.code).toBe('CATEGORY_REQUIRED');

    expect(await integration.prisma.transaction.count({ where: { userId: owner.id } })).toBe(0);
  });

  it('posts reviewed values', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);

    const ofx = Buffer.from(
      [
        'OFXHEADER:100',
        'DATA:OFXSGML',
        '',
        '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL',
        '<BANKTRANLIST>',
        '<STMTTRN><DTPOSTED>20261201<TRNAMT>-50.00<FITID>A<NAME>Mercado Central</STMTTRN>',
        '<STMTTRN><DTPOSTED>20261201<TRNAMT>-50.00<FITID>A<NAME>Mercado Central</STMTTRN>',
        '<STMTTRN><DTPOSTED>20261201<TRNAMT>-20.00<FITID>B<NAME>Skip Me</STMTTRN>',
        '<STMTTRN><DTPOSTED>20261201<TRNAMT>-30.00<FITID>C<NAME>Original C</STMTTRN>',
        '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
      ].join('\n'),
      'utf8',
    );

    const upload = await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', ofx, { filename: 'fitids.ofx', contentType: 'application/x-ofx' })
      .expect(202);
    await waitForBatchStatus(integration.prisma, upload.body.id, ['READY_FOR_REVIEW']);

    const detail = await http()
      .get(`/imports/statements/${upload.body.id}`)
      .set('Authorization', owner.token)
      .expect(200);
    const items = detail.body.items;

    // Skip B
    const p1 = await http()
      .patch(`/imports/statements/${upload.body.id}/items/${items[2].id}`)
      .set('Authorization', owner.token)
      .send({ revision: 0, skip: true })
      .expect(200);

    // Rename & recategorize C
    const p2 = await http()
      .patch(`/imports/statements/${upload.body.id}/items/${items[3].id}`)
      .set('Authorization', owner.token)
      .send({
        revision: p1.body.summary.revision,
        name: 'Renamed C',
        categoryId: owner.foodCategoryId,
      })
      .expect(200);

    const committed = await http()
      .post(`/imports/statements/${upload.body.id}/commit`)
      .set('Authorization', owner.token)
      .send({ confirm: true, revision: p2.body.summary.revision })
      .expect(200);

    expect(committed.body).toMatchObject({
      status: 'COMMITTED',
      totalRows: 4,
      importedCount: 2,
      duplicateCount: 1,
      skippedCount: 1,
      unresolvedCount: 0,
    });

    // Check bank account balance (1000 - 50 - 30 = 920)
    const accountsRes = await http()
      .get('/bank-accounts')
      .set('Authorization', owner.token)
      .expect(200);
    const checking = accountsRes.body.find((a: { id: string }) => a.id === owner.accountId);
    expect(checking.currentBalance).toBe(920);
  });

  it('adds zero on reimport', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);

    const csv = Buffer.from(
      'date,description,amount\n2026-12-01,Mercado,-12.50\n2026-12-01,Mercado,-12.50\n',
      'utf8',
    );

    const up1 = await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', csv, { filename: 's1.csv', contentType: 'text/csv' })
      .expect(202);
    await waitForBatchStatus(integration.prisma, up1.body.id, ['READY_FOR_REVIEW']);

    const c1 = await http()
      .post(`/imports/statements/${up1.body.id}/commit`)
      .set('Authorization', owner.token)
      .send({ confirm: true, revision: 0 })
      .expect(200);
    expect(c1.body.importedCount).toBe(2);
    expect(c1.body.duplicateCount).toBe(0);

    // Re-upload identical bytes -> 0 imported, 2 duplicates
    const up2 = await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', csv, { filename: 's2.csv', contentType: 'text/csv' })
      .expect(202);
    await waitForBatchStatus(integration.prisma, up2.body.id, ['READY_FOR_REVIEW']);

    const c2 = await http()
      .post(`/imports/statements/${up2.body.id}/commit`)
      .set('Authorization', owner.token)
      .send({ confirm: true, revision: 0 })
      .expect(200);
    expect(c2.body.importedCount).toBe(0);
    expect(c2.body.duplicateCount).toBe(2);

    const ledgerCount = await integration.prisma.transaction.count({
      where: { userId: owner.id, bankAccountId: owner.accountId },
    });
    expect(ledgerCount).toBe(2);

    // Another owned account imports both
    const acc2 = await integration.prisma.bankAccount.create({
      data: {
        userId: owner.id,
        name: 'Secondary',
        initialBalance: 0,
        type: 'CASH',
        color: '#000',
      },
    });
    const up3 = await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', acc2.id)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', csv, { filename: 's3.csv', contentType: 'text/csv' })
      .expect(202);
    await waitForBatchStatus(integration.prisma, up3.body.id, ['READY_FOR_REVIEW']);
    const c3 = await http()
      .post(`/imports/statements/${up3.body.id}/commit`)
      .set('Authorization', owner.token)
      .send({ confirm: true, revision: 0 })
      .expect(200);
    expect(c3.body.importedCount).toBe(2);
  });

  it('rolls back partial publication', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);

    const upload = await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', Buffer.from('date,description,amount\n2026-12-01,Mercado,-10.00\n'), {
        filename: 'rb.csv',
        contentType: 'text/csv',
      })
      .expect(202);
    await waitForBatchStatus(integration.prisma, upload.body.id, ['READY_FOR_REVIEW']);

    const auditSvc = integration.app.get(AuditLogService);
    const origRecord = auditSvc.record.bind(auditSvc);
    let failOnce = true;
    const spy = vi.spyOn(auditSvc, 'record').mockImplementation(async (input, tx) => {
      if (input.action === 'STATEMENT_IMPORT_COMMITTED' && failOnce) {
        failOnce = false;
        throw new Error('forced-audit-failure');
      }
      return origRecord(input, tx);
    });

    try {
      await http()
        .post(`/imports/statements/${upload.body.id}/commit`)
        .set('Authorization', owner.token)
        .send({ confirm: true, revision: 0 })
        .expect(500);

      // Entire transaction rolled back: READY, 0 transactions, 0 claims, 0 audits
      const batchAfterFail = await integration.prisma.statementImportBatch.findUnique({
        where: { id: upload.body.id },
      });
      expect(batchAfterFail?.status).toBe('READY_FOR_REVIEW');
      expect(await integration.prisma.transaction.count({ where: { userId: owner.id } })).toBe(0);
      expect(
        await integration.prisma.statementImportItem.count({
          where: { batchId: upload.body.id, importFingerprint: { not: null } },
        }),
      ).toBe(0);

      // Retry succeeds cleanly with exact D6 metadata
      const ok = await http()
        .post(`/imports/statements/${upload.body.id}/commit`)
        .set('Authorization', owner.token)
        .send({ confirm: true, revision: 0 })
        .expect(200);
      expect(ok.body.importedCount).toBe(1);

      const batchAudit = await integration.prisma.auditLog.findFirst({
        where: {
          userId: owner.id,
          action: 'STATEMENT_IMPORT_COMMITTED',
          resourceId: upload.body.id,
        },
      });
      expect(batchAudit?.resourceType).toBe('statement_import_batch');
      expect(batchAudit?.outcome).toBe('SUCCESS');
      expect(batchAudit?.metadata).toEqual({ transactionsCount: 1 });
    } finally {
      spy.mockRestore();
    }
  });
});
