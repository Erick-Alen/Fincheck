import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createIntegrationApp } from '../../../test/create-integration-app';
import { MAX_STATEMENT_FILE_BYTES } from './statement-envelope';
import { sha256Hex } from './statement-identity';
import { InlineStatementImportQueue } from './statement-import.queue';
import { StatementImportsService } from './statement-imports.service';
import { createStatementTestUser, waitForBatchStatus } from './statement-test-helpers';

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

const VALID_CSV = Buffer.from('date,description,amount\n2026-12-01,Mercado,-25.50\n', 'utf8');
const VALID_OFX = Buffer.from(
  'OFXHEADER:100\nDATA:OFXSGML\n\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL<BANKTRANLIST><STMTTRN><DTPOSTED>20261201<TRNAMT>-25.50<NAME>Mercado</STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
  'utf8',
);

describe.runIf(hasDb)('statement-http', () => {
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

  it('stages before dispatch', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);

    const svc = integration.app.get(StatementImportsService);
    const queue = svc.getQueue() as InlineStatementImportQueue;
    queue.setPaused(true);

    try {
      const r1 = await http()
        .post('/imports/statements')
        .set('Authorization', owner.token)
        .field('bankAccountId', owner.accountId)
        .field('timeZone', 'America/Sao_Paulo')
        .attach('file', VALID_CSV, { filename: 'Statement.CSV', contentType: 'text/csv' })
        .expect(202);

      const r2 = await http()
        .post('/imports/statements')
        .set('Authorization', owner.token)
        .field('bankAccountId', owner.accountId)
        .field('timeZone', 'America/Sao_Paulo')
        .attach('file', VALID_CSV, { filename: 'second.csv', contentType: 'application/vnd.ms-excel' })
        .expect(202);

      expect(r1.body.status).toBe('PENDING');
      expect(r2.body.status).toBe('PENDING');
      expect(r1.body.id).not.toBe(r2.body.id);

      const b1 = await integration.prisma.statementImportBatch.findUnique({ where: { id: r1.body.id } });
      const b2 = await integration.prisma.statementImportBatch.findUnique({ where: { id: r2.body.id } });
      expect(b1?.fileHash).toBe(sha256Hex(VALID_CSV));
      expect(b2?.fileHash).toBe(sha256Hex(VALID_CSV));
      expect(Buffer.from(b1!.sourceBytes!)).toEqual(VALID_CSV);
      expect(b1?.totalRows).toBe(0);

      // Test OFX MIME pairs and exactly 5 MiB file
      const owner2 = await createStatementTestUser(integration.prisma, integration.app);
      userIds.push(owner2.id);

      await http()
        .post('/imports/statements')
        .set('Authorization', owner2.token)
        .field('bankAccountId', owner2.accountId)
        .field('timeZone', 'America/Sao_Paulo')
        .attach('file', VALID_OFX, { filename: 'bank.OFX', contentType: 'application/x-ofx' })
        .expect(202);

      await http()
        .post('/imports/statements')
        .set('Authorization', owner2.token)
        .field('bankAccountId', owner2.accountId)
        .field('timeZone', 'America/Sao_Paulo')
        .attach('file', VALID_OFX, { filename: 'bank.ofx', contentType: 'application/ofx' })
        .expect(202);

      const header = 'date,description,amount\n';
      const padRow = '2026-12-01,Pad,-1.00\n';
      const exact5MiB = Buffer.concat([
        Buffer.from(header, 'utf8'),
        Buffer.from(padRow, 'utf8'),
        Buffer.alloc(MAX_STATEMENT_FILE_BYTES - header.length - padRow.length, ' '),
      ]);
      expect(exact5MiB.length).toBe(MAX_STATEMENT_FILE_BYTES);

      await http()
        .post('/imports/statements')
        .set('Authorization', owner2.token)
        .field('bankAccountId', owner2.accountId)
        .field('timeZone', 'America/Sao_Paulo')
        .attach('file', exact5MiB, { filename: 'exact.csv', contentType: 'text/csv' })
        .expect(202);
    } finally {
      queue.setPaused(false);
    }
  });

  it('rejects invalid envelopes', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);

    const beforeCount = await integration.prisma.statementImportBatch.count({
      where: { userId: owner.id },
    });

    // Empty file -> 400
    await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', Buffer.alloc(0), { filename: 'empty.csv', contentType: 'text/csv' })
      .expect(400);

    // Invalid UUID -> 400
    await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', 'not-a-uuid')
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', VALID_CSV, { filename: 'a.csv', contentType: 'text/csv' })
      .expect(400);

    // Invalid timeZone -> 400
    await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'Mars/Olympus')
      .attach('file', VALID_CSV, { filename: 'a.csv', contentType: 'text/csv' })
      .expect(400);

    // Extra field -> 400
    await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .field('extra', 'nope')
      .attach('file', VALID_CSV, { filename: 'a.csv', contentType: 'text/csv' })
      .expect(400);

    // 5 MiB + 1 -> 413
    const tooLarge = Buffer.alloc(MAX_STATEMENT_FILE_BYTES + 1, 'a');
    await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', tooLarge, { filename: 'big.csv', contentType: 'text/csv' })
      .expect(413);

    // Wrong MIME -> 415
    await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', VALID_CSV, { filename: 'a.csv', contentType: 'application/json' })
      .expect(415);

    // Wrong CSV header -> 415
    await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', Buffer.from('foo,bar,baz\n1,2,3\n'), {
        filename: 'a.csv',
        contentType: 'text/csv',
      })
      .expect(415);

    // NUL byte / malformed UTF-8 -> 415
    await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', Buffer.from([0x64, 0x00, 0x61]), {
        filename: 'a.csv',
        contentType: 'text/csv',
      })
      .expect(415);

    await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', Buffer.from([0xff, 0xfe, 0xfd]), {
        filename: 'a.csv',
        contentType: 'text/csv',
      })
      .expect(415);

    // XML DTD / ENTITY -> 415
    const xxeOfx = Buffer.from(
      '<?xml version="1.0"?><!DOCTYPE OFX [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><OFX></OFX>',
      'utf8',
    );
    await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', xxeOfx, { filename: 'xxe.ofx', contentType: 'application/x-ofx' })
      .expect(415);

    const afterCount = await integration.prisma.statementImportBatch.count({
      where: { userId: owner.id },
    });
    expect(afterCount).toBe(beforeCount);
  });

  it('preserves session ordering', async () => {
    const futurePurge = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    const pastPurge = new Date(Date.now() - 1000);
    const graceUser = await createStatementTestUser(integration.prisma, integration.app, {
      deletedAt: new Date(),
      scheduledPurgeAt: futurePurge,
      tokenVersion: 1,
    });
    userIds.push(graceUser.id);

    const jwt = integration.app.get(JwtService);
    const revokedToken = `Bearer ${jwt.sign({ sub: graceUser.id, tokenVersion: 0 })}`;
    const expiredToken = `Bearer ${jwt.sign({ sub: graceUser.id, tokenVersion: 1 }, { expiresIn: '-10s' })}`;

    const pastPurgeUser = await createStatementTestUser(integration.prisma, integration.app, {
      deletedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
      scheduledPurgeAt: pastPurge,
    });
    userIds.push(pastPurgeUser.id);

    const batchId = randomUUID();
    const itemId = randomUUID();

    // Absent, expired, revoked-during-grace, and past-purge tokens all return 401 on all 5 routes
    for (const auth of [undefined, expiredToken, revokedToken, pastPurgeUser.token]) {
      const reqGetList = http().get('/imports/statements');
      const reqGetDetail = http().get(`/imports/statements/${batchId}`);
      const reqPost = http().post('/imports/statements');
      const reqPatch = http().patch(`/imports/statements/${batchId}/items/${itemId}`).send({ revision: 0, skip: true });
      const reqCommit = http().post(`/imports/statements/${batchId}/commit`).send({ confirm: true, revision: 0 });
      if (auth) {
        reqGetList.set('Authorization', auth);
        reqGetDetail.set('Authorization', auth);
        reqPost.set('Authorization', auth);
        reqPatch.set('Authorization', auth);
        reqCommit.set('Authorization', auth);
      }
      await reqGetList.expect(401);
      await reqGetDetail.expect(401);
      await reqPost.expect(401);
      await reqPatch.expect(401);
      await reqCommit.expect(401);
    }

    // Active grace token: 200 on reads, 403 ACCOUNT_PENDING_DELETION on mutations
    const existingBatch = await integration.prisma.statementImportBatch.create({
      data: {
        id: batchId,
        userId: graceUser.id,
        bankAccountId: graceUser.accountId,
        fileHash: sha256Hex(VALID_CSV),
        format: 'CSV',
        timeZone: 'America/Sao_Paulo',
        status: 'READY_FOR_REVIEW',
      },
    });
    await http().get('/imports/statements').set('Authorization', graceUser.token).expect(200);
    await http().get(`/imports/statements/${existingBatch.id}`).set('Authorization', graceUser.token).expect(200);

    const postRes = await http()
      .post('/imports/statements')
      .set('Authorization', graceUser.token)
      .field('bankAccountId', graceUser.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', VALID_CSV, { filename: 'a.csv', contentType: 'text/csv' })
      .expect(403);
    expect(postRes.body.code).toBe('ACCOUNT_PENDING_DELETION');

    const patchRes = await http()
      .patch(`/imports/statements/${existingBatch.id}/items/${itemId}`)
      .set('Authorization', graceUser.token)
      .send({ revision: 0, skip: true })
      .expect(403);
    expect(patchRes.body.code).toBe('ACCOUNT_PENDING_DELETION');

    const commitRes = await http()
      .post(`/imports/statements/${existingBatch.id}/commit`)
      .set('Authorization', graceUser.token)
      .send({ confirm: true, revision: 0 })
      .expect(403);
    expect(commitRes.body.code).toBe('ACCOUNT_PENDING_DELETION');
  });

  it('isolates owners', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    const otherAdmin = await createStatementTestUser(integration.prisma, integration.app, {
      role: 'ADMIN',
    });
    userIds.push(owner.id, otherAdmin.id);

    const uploadRes = await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', VALID_CSV, { filename: 'a.csv', contentType: 'text/csv' })
      .expect(202);

    await waitForBatchStatus(integration.prisma, uploadRes.body.id, ['READY_FOR_REVIEW']);
    const detail = await http()
      .get(`/imports/statements/${uploadRes.body.id}`)
      .set('Authorization', owner.token)
      .expect(200);
    const itemId = detail.body.items[0].id;

    // Foreign admin sees empty list and 404 on detail/patch/commit/upload-to-foreign-account
    const adminList = await http()
      .get('/imports/statements')
      .set('Authorization', otherAdmin.token)
      .expect(200);
    expect(adminList.body.items).toEqual([]);

    await http()
      .get(`/imports/statements/${uploadRes.body.id}`)
      .set('Authorization', otherAdmin.token)
      .expect(404);
    await http()
      .patch(`/imports/statements/${uploadRes.body.id}/items/${itemId}`)
      .set('Authorization', otherAdmin.token)
      .send({ revision: 0, skip: true })
      .expect(404);
    await http()
      .post(`/imports/statements/${uploadRes.body.id}/commit`)
      .set('Authorization', otherAdmin.token)
      .send({ confirm: true, revision: 0 })
      .expect(404);
    await http()
      .post('/imports/statements')
      .set('Authorization', otherAdmin.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', VALID_CSV, { filename: 'a.csv', contentType: 'text/csv' })
      .expect(404);

    // Owner using foreign category on PATCH -> 404
    await http()
      .patch(`/imports/statements/${uploadRes.body.id}/items/${itemId}`)
      .set('Authorization', owner.token)
      .send({ revision: 0, categoryId: otherAdmin.groceriesCategoryId })
      .expect(404);
  });

  it('bounds admission and requests', async () => {
    const owner1 = await createStatementTestUser(integration.prisma, integration.app);
    const owner2 = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner1.id, owner2.id);

    const svc = integration.app.get(StatementImportsService);
    const queue = svc.getQueue() as InlineStatementImportQueue;
    queue.setPaused(true);

    try {
      const results = await Promise.all(
        [1, 2, 3, 4].map(() =>
          http()
            .post('/imports/statements')
            .set('Authorization', owner1.token)
            .field('bankAccountId', owner1.accountId)
            .field('timeZone', 'America/Sao_Paulo')
            .attach('file', VALID_CSV, { filename: 'a.csv', contentType: 'text/csv' }),
        ),
      );
      const statuses = results.map(r => r.status).sort();
      expect(statuses).toEqual([202, 202, 202, 429]);

      // Second owner is unaffected
      await http()
        .post('/imports/statements')
        .set('Authorization', owner2.token)
        .field('bankAccountId', owner2.accountId)
        .field('timeZone', 'America/Sao_Paulo')
        .attach('file', VALID_CSV, { filename: 'a.csv', contentType: 'text/csv' })
        .expect(202);
    } finally {
      queue.setPaused(false);
    }
  });

  it('paginates private projections', async () => {
    const owner = await createStatementTestUser(integration.prisma, integration.app);
    userIds.push(owner.id);

    const upload = await http()
      .post('/imports/statements')
      .set('Authorization', owner.token)
      .field('bankAccountId', owner.accountId)
      .field('timeZone', 'America/Sao_Paulo')
      .attach('file', VALID_CSV, { filename: 'a.csv', contentType: 'text/csv' })
      .expect(202);
    await waitForBatchStatus(integration.prisma, upload.body.id, ['READY_FOR_REVIEW']);

    const listRes = await http()
      .get('/imports/statements?page=1&pageSize=1')
      .set('Authorization', owner.token)
      .expect(200);
    expect(listRes.body.page).toBe(1);
    expect(listRes.body.pageSize).toBe(1);
    expect(Object.keys(listRes.body.items[0]).sort()).toEqual([
      'bankAccountId',
      'createdAt',
      'duplicateCount',
      'errorMessage',
      'id',
      'importedCount',
      'revision',
      'skippedCount',
      'status',
      'timeZone',
      'totalRows',
      'unresolvedCount',
    ]);

    const detailRes = await http()
      .get(`/imports/statements/${upload.body.id}?page=1&pageSize=100`)
      .set('Authorization', owner.token)
      .expect(200);
    expect(Object.keys(detailRes.body.items[0]).sort()).toEqual([
      'categoryId',
      'day',
      'duplicate',
      'id',
      'name',
      'rowNumber',
      'signedAmountCents',
      'skip',
      'suggestionSource',
      'transactionId',
      'type',
    ]);

    await http().get('/imports/statements?page=0').set('Authorization', owner.token).expect(400);
    await http().get('/imports/statements?pageSize=101').set('Authorization', owner.token).expect(400);
    await http().get('/imports/statements/not-a-uuid').set('Authorization', owner.token).expect(400);
    await http().get(`/imports/statements/${randomUUID()}`).set('Authorization', owner.token).expect(404);
  });
});
