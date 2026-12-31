import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createIntegrationApp } from '../../../test/create-integration-app';
import { createStatementTestUser, waitForBatchStatus } from './statement-test-helpers';

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

const DUP_OFX = Buffer.from(
  [
    'OFXHEADER:100',
    'DATA:OFXSGML',
    '',
    '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL',
    '<BANKTRANLIST>',
    '<STMTTRN><DTPOSTED>20261201<TRNAMT>-20.00<FITID>A<NAME>Mercado</STMTTRN>',
    '<STMTTRN><DTPOSTED>20261201<TRNAMT>-20.00<FITID>A<NAME>Mercado</STMTTRN>',
    '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
  ].join('\n'),
  'utf8',
);

describe.runIf(hasDb)('statement-review', () => {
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

  it('limits review edits', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);

    const upload = await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', DUP_OFX, { filename: 'dup.ofx', contentType: 'application/x-ofx' })
      .expect(202);
    await waitForBatchStatus(integration.prisma, upload.body.id, ['READY_FOR_REVIEW']);

    const detail = await http()
      .get(`/imports/statements/${upload.body.id}`)
      .set('Authorization', owner.token)
      .expect(200);
    const [firstItem, dupItem] = detail.body.items;

    const dbBefore = await integration.prisma.statementImportItem.findUnique({
      where: { id: firstItem.id },
    });

    // Empty edit -> 400
    await http()
      .patch(`/imports/statements/${upload.body.id}/items/${firstItem.id}`)
      .set('Authorization', owner.token)
      .send({ revision: 0 })
      .expect(400);

    // Incompatible category type (Salary INCOME on OUTCOME) -> 400
    await http()
      .patch(`/imports/statements/${upload.body.id}/items/${firstItem.id}`)
      .set('Authorization', owner.token)
      .send({ revision: 0, categoryId: owner.salaryCategoryId })
      .expect(400);

    // Unsafe formula name -> 400
    await http()
      .patch(`/imports/statements/${upload.body.id}/items/${firstItem.id}`)
      .set('Authorization', owner.token)
      .send({ revision: 0, name: '=SUM(A1)' })
      .expect(400);

    // Immutable field -> 400 (forbidNonWhitelisted)
    await http()
      .patch(`/imports/statements/${upload.body.id}/items/${firstItem.id}`)
      .set('Authorization', owner.token)
      .send({ revision: 0, sourceHash: '0'.repeat(64) })
      .expect(400);

    // Duplicate item -> 409 DUPLICATE_ITEM
    const dupRes = await http()
      .patch(`/imports/statements/${upload.body.id}/items/${dupItem.id}`)
      .set('Authorization', owner.token)
      .send({ revision: 0, name: 'Edit Dup' })
      .expect(409);
    expect(dupRes.body.code).toBe('DUPLICATE_ITEM');

    // Valid name + category edit -> revision increments to 1, manual suggestionSource
    const edit1 = await http()
      .patch(`/imports/statements/${upload.body.id}/items/${firstItem.id}`)
      .set('Authorization', owner.token)
      .send({ revision: 0, name: 'Supermercado Novo', categoryId: owner.foodCategoryId })
      .expect(200);
    expect(edit1.body.summary.revision).toBe(1);
    expect(edit1.body.item.name).toBe('Supermercado Novo');
    expect(edit1.body.item.suggestionSource).toBe('manual');

    // Type change clears incompatible category and sets suggestionSource to none
    const edit2 = await http()
      .patch(`/imports/statements/${upload.body.id}/items/${firstItem.id}`)
      .set('Authorization', owner.token)
      .send({ revision: 1, type: 'INCOME' })
      .expect(200);
    expect(edit2.body.summary.revision).toBe(2);
    expect(edit2.body.item.categoryId).toBeNull();
    expect(edit2.body.item.suggestionSource).toBe('none');
    expect(edit2.body.summary.unresolvedCount).toBe(1);

    // Source hash never changes
    const dbAfter = await integration.prisma.statementImportItem.findUnique({
      where: { id: firstItem.id },
    });
    expect(dbAfter?.sourceHash).toBe(dbBefore?.sourceHash);
  });

  it('serializes revisions', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);

    const upload = await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', Buffer.from('date,description,amount\n2026-12-01,Mercado,-10.00\n'), {
        filename: 'a.csv',
        contentType: 'text/csv',
      })
      .expect(202);
    await waitForBatchStatus(integration.prisma, upload.body.id, ['READY_FOR_REVIEW']);

    const detail = await http()
      .get(`/imports/statements/${upload.body.id}`)
      .set('Authorization', owner.token)
      .expect(200);
    const itemId = detail.body.items[0].id;

    // Two concurrent PATCHes at revision 0 -> one 200, one 409 STALE_REVIEW
    const [p1, p2] = await Promise.all([
      http()
        .patch(`/imports/statements/${upload.body.id}/items/${itemId}`)
        .set('Authorization', owner.token)
        .send({ revision: 0, name: 'Tab A' }),
      http()
        .patch(`/imports/statements/${upload.body.id}/items/${itemId}`)
        .set('Authorization', owner.token)
        .send({ revision: 0, name: 'Tab B' }),
    ]);
    const patchStatuses = [p1.status, p2.status].sort();
    expect(patchStatuses).toEqual([200, 409]);
    const stale = p1.status === 409 ? p1 : p2;
    expect(stale.body.code).toBe('STALE_REVIEW');

    // Race PATCH vs commit at revision 1
    const [patchRace, commitRace] = await Promise.all([
      http()
        .patch(`/imports/statements/${upload.body.id}/items/${itemId}`)
        .set('Authorization', owner.token)
        .send({ revision: 1, name: 'Late Edit' }),
      http()
        .post(`/imports/statements/${upload.body.id}/commit`)
        .set('Authorization', owner.token)
        .send({ confirm: true, revision: 1 }),
    ]);

    expect([patchRace.status, commitRace.status].sort()).toEqual([200, 409]);
    if (patchRace.status === 200) {
      expect(commitRace.body.code).toBe('STALE_REVIEW');
    } else {
      expect(patchRace.body.code).toBe('INVALID_STATE');
    }
  });
});
