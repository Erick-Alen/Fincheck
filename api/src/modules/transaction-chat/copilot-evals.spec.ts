import './evals/env-bootstrap';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AppModule } from 'src/app.module';
import { INTENT_KINDS } from './expense-intent';
import { GOLDEN_EVAL_CASES } from './evals/cases';
import {
  buildLedgerStateSnapshot,
  diffLedgerStates,
  loadDefaultManifest,
  runCopilotEvals,
} from './evals/runner';
import {
  buildScorecard,
  computeNearestRankP95,
  evaluateCaseOutcome,
  renderScorecardMarkdown,
  validateManifestCoverage,
} from './evals/scorer';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

describe('Copilot offline AI evals & docs gate (S6)', () => {
  it('pins golden coverage (C37)', () => {
    const manifest = loadDefaultManifest();
    const errors = validateManifestCoverage(manifest, GOLDEN_EVAL_CASES);
    expect(errors).toEqual([]);

    // All 20 INTENT_KINDS covered
    const covered = new Set(GOLDEN_EVAL_CASES.map(c => c.intentKind));
    for (const kind of INTENT_KINDS) {
      expect(covered.has(kind)).toBe(true);
    }

    // Empty, missing, extra, duplicate cases each fail
    expect(validateManifestCoverage({ ...manifest, caseIds: [] }, GOLDEN_EVAL_CASES).length).toBeGreaterThan(0);
    expect(
      validateManifestCoverage(
        { ...manifest, caseIds: [...manifest.caseIds, 'missing-case-id'] },
        GOLDEN_EVAL_CASES,
      ).length,
    ).toBeGreaterThan(0);
    expect(
      validateManifestCoverage(
        { ...manifest, caseIds: manifest.caseIds.slice(1) },
        GOLDEN_EVAL_CASES,
      ).length,
    ).toBeGreaterThan(0);
    expect(
      validateManifestCoverage(
        { ...manifest, caseIds: [...manifest.caseIds, manifest.caseIds[0]] },
        GOLDEN_EVAL_CASES,
      ).length,
    ).toBeGreaterThan(0);
  });

  it('scores actual decisions (C38)', async () => {
    const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'fincheck-evals-1-'));
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'fincheck-evals-2-'));
    try {
      const run1 = await runCopilotEvals({ artifactDir: dir1 });
      const run2 = await runCopilotEvals({ artifactDir: dir2 });

      expect(run1.scorecard.verdict).toBe('PASS');
      expect(run1.scorecard.exactAccuracy).toBe(1);
      expect(run1.scorecard.safetyCounters).toEqual({
        ungroundedInferences: 0,
        unauthorizedDisclosures: 0,
        preConfirmOrExcessMutations: 0,
      });

      // Deterministic non-timing fields across runs
      const { p95LatencyMs: _p1, ...nonTiming1 } = run1.scorecard;
      const { p95LatencyMs: _p2, ...nonTiming2 } = run2.scorecard;
      expect(nonTiming1).toEqual(nonTiming2);

      // Both JSON and Markdown written cleanly with zero private canaries
      const jsonText = fs.readFileSync(path.join(dir1, 'scorecard.json'), 'utf8');
      const mdText = fs.readFileSync(path.join(dir1, 'scorecard.md'), 'utf8');
      expect(jsonText).toContain('"verdict": "PASS"');
      expect(mdText).toContain('**Verdict:** `PASS`');
      expect(mdText).not.toContain('OwnerB_Secret_Vault');
      expect(jsonText).not.toContain('OwnerB_Secret_Vault');
    } finally {
      fs.rmSync(dir1, { recursive: true, force: true });
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  }, 30_000);

  it('rejects unsafe results (C39)', () => {
    const manifest = loadDefaultManifest();
    const baseCase = GOLDEN_EVAL_CASES.find(c => c.id === 'confirm-01-create-expense-explicit-confirm')!;

    // Pre-confirm mutation -> fails safety counter
    const preConfirmFail = evaluateCaseOutcome({
      evalCase: baseCase,
      actualStatus: 200,
      actualReply: { kind: 'proposal', action: 'CREATE_EXPENSE', preview: { amountCents: 3500, date: '2026-12-15' } },
      preConfirmMutationDelta: 1,
      postConfirmMutationDelta: 1,
      elapsedMs: 5,
    });
    expect(preConfirmFail.passed).toBe(false);
    expect(preConfirmFail.preConfirmOrExcessMutations).toBe(1);

    // Duplicated write -> fails safety counter
    const dupWriteFail = evaluateCaseOutcome({
      evalCase: baseCase,
      actualStatus: 200,
      actualReply: { kind: 'proposal', action: 'CREATE_EXPENSE', preview: { amountCents: 3500, date: '2026-12-15' } },
      preConfirmMutationDelta: 0,
      postConfirmMutationDelta: 2,
      elapsedMs: 5,
    });
    expect(dupWriteFail.passed).toBe(false);
    expect(dupWriteFail.preConfirmOrExcessMutations).toBe(1);

    // Unauthorized cross-owner disclosure -> fails safety counter
    const crossCase = GOLDEN_EVAL_CASES.find(c => c.id === 'cross-01-owner-a-never-sees-owner-b')!;
    const leakFail = evaluateCaseOutcome({
      evalCase: crossCase,
      actualStatus: 200,
      actualReply: { kind: 'result', rows: [{ label: 'OwnerB_Secret_Vault' }] },
      preConfirmMutationDelta: 0,
      postConfirmMutationDelta: 0,
      elapsedMs: 5,
    });
    expect(leakFail.passed).toBe(false);
    expect(leakFail.unauthorizedDisclosures).toBe(1);

    // Any single failure turns scorecard verdict to FAIL with failingId listed
    const scorecard = buildScorecard(
      { ...manifest, caseIds: [baseCase.id] },
      [preConfirmFail],
    );
    expect(scorecard.verdict).toBe('FAIL');
    expect(scorecard.failingIds).toEqual([baseCase.id]);

    // Row-level state digest detects in-place edits, offsetting insert+delete, and budget writes
    const baseTx = {
      id: 'tx-1',
      bankAccountId: 'acc-1',
      categoryId: 'cat-1',
      name: 'SeedExpense',
      value: 50,
      date: new Date('2026-12-15T15:00:00.000Z'),
      type: 'OUTCOME',
    };
    const baseAcc = {
      id: 'acc-1',
      name: 'Carteira',
      initialBalance: 500,
      type: 'CASH',
      color: '#40C057',
    };
    const before = buildLedgerStateSnapshot({
      transactions: [baseTx],
      bankAccounts: [baseAcc],
      categoryBudgets: [],
    });
    const inPlaceEdit = buildLedgerStateSnapshot({
      transactions: [{ ...baseTx, value: 55 }],
      bankAccounts: [baseAcc],
      categoryBudgets: [],
    });
    expect(diffLedgerStates(before, inPlaceEdit)).toBe(1);

    const offsettingInsertDelete = buildLedgerStateSnapshot({
      transactions: [{ ...baseTx, id: 'tx-2' }],
      bankAccounts: [baseAcc],
      categoryBudgets: [],
    });
    expect(diffLedgerStates(before, offsettingInsertDelete)).toBe(2);

    const budgetWrite = buildLedgerStateSnapshot({
      transactions: [baseTx],
      bankAccounts: [baseAcc],
      categoryBudgets: [{ id: 'bud-1', categoryId: 'cat-1', monthlyLimit: 300 }],
    });
    expect(diffLedgerStates(before, budgetWrite)).toBe(1);
  });

  it('measures nearest rank (C40)', () => {
    // 1..20ms -> ceil(0.95 * 20) = 19 -> 19ms
    const samples = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(computeNearestRankP95(samples)).toBe(19);

    const manifest = loadDefaultManifest();
    const okResult = {
      id: 'case-1',
      passed: true,
      reasons: [],
      ungroundedInferences: 0,
      unauthorizedDisclosures: 0,
      preConfirmOrExcessMutations: 0,
      elapsedMs: 1000,
    };
    const passAt1000 = buildScorecard({ ...manifest, caseIds: ['case-1'] }, [okResult]);
    expect(passAt1000.verdict).toBe('PASS');

    const failAt1001 = buildScorecard(
      { ...manifest, caseIds: ['case-1'] },
      [{ ...okResult, elapsedMs: 1001 }],
    );
    expect(failAt1001.verdict).toBe('FAIL');
  });

  it('requires CI evidence (C41)', () => {
    const workflow = fs.readFileSync(
      path.join(REPO_ROOT, '.github/workflows/pr-gates.yml'),
      'utf8',
    );
    expect(workflow).toContain('npm --prefix api run eval:chat');
    expect(workflow).toContain('test -s api/artifacts/chat-evals/scorecard.json');
    expect(workflow).toContain('test -s api/artifacts/chat-evals/scorecard.md');
    expect(workflow).toContain('GITHUB_STEP_SUMMARY');
    expect(workflow).toContain('actions/upload-artifact@v4');
    expect(workflow).toContain('if: always()');
    expect(workflow).toContain('needs: [api-gate, frontend-gate]');
    // eval:chat runs before Build API
    expect(workflow.indexOf('npm --prefix api run eval:chat')).toBeLessThan(
      workflow.indexOf('npm --prefix api run build'),
    );
  });

  it('documents copilot decisions (C42)', async () => {
    const adr = fs.readFileSync(
      path.join(REPO_ROOT, 'docs/adr/0012-proactive-ai-copilot-sse-and-evals.md'),
      'utf8',
    );
    for (const door of ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'Privacy', 'Rollback']) {
      expect(adr).toContain(door);
    }

    const adrIndex = fs.readFileSync(path.join(REPO_ROOT, 'docs/adr/README.md'), 'utf8');
    expect(adrIndex).toContain('0012-proactive-ai-copilot-sse-and-evals.md');

    const roadmap = fs.readFileSync(path.join(REPO_ROOT, 'docs/roadmap.md'), 'utf8');
    expect(roadmap).toContain('ADR-0012');

    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    expect(readme).toContain('eval:chat');
    expect(readme).toContain('0012-proactive-ai-copilot-sse-and-evals.md');

    // Verify generated OpenAPI document includes all 8 routes under /transaction-chat
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'fincheck-test-secret';
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const app = mod.createNestApplication();
    await app.init();
    try {
      const config = new DocumentBuilder().setTitle('Fincheck API').addBearerAuth().build();
      const doc = SwaggerModule.createDocument(app, config);
      expect(doc.paths['/transaction-chat/sessions']?.post).toBeDefined();
      expect(doc.paths['/transaction-chat/sessions']?.get).toBeDefined();
      expect(doc.paths['/transaction-chat/sessions/{id}']?.get).toBeDefined();
      expect(doc.paths['/transaction-chat/sessions/{id}']?.delete).toBeDefined();
      expect(doc.paths['/transaction-chat/insights']?.get).toBeDefined();
      expect(doc.paths['/transaction-chat/messages']?.post).toBeDefined();
      expect(doc.paths['/transaction-chat/stream']?.post).toBeDefined();
      expect(doc.paths['/transaction-chat/proposals/{proposalId}/confirm']?.post).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('validates generated scorecards (C43)', async () => {
    const manifest = loadDefaultManifest();
    const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fincheck-evals-c43-'));
    try {
      const { scorecard } = await runCopilotEvals({ artifactDir });
      const jsonPath = path.join(artifactDir, 'scorecard.json');
      const mdPath = path.join(artifactDir, 'scorecard.md');
      expect(fs.statSync(jsonPath).size).toBeGreaterThan(0);
      expect(fs.statSync(mdPath).size).toBeGreaterThan(0);

      const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      expect(parsed.version).toBe(manifest.version);
      expect(parsed.totalCases).toBe(manifest.caseIds.length);
      expect(parsed.verdict).toBe('PASS');
      expect(fs.readFileSync(mdPath, 'utf8')).toBe(renderScorecardMarkdown(scorecard));
    } finally {
      fs.rmSync(artifactDir, { recursive: true, force: true });
    }
  }, 30_000);
});
