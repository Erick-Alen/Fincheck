import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '../../../..');

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, relPath), 'utf8');
}

describe('statement-runtime', () => {
  it('documents and isolates queue modes', () => {
    const compose = readRepoFile('docker-compose.yml');
    expect(compose).toContain('redis:7-alpine');
    expect(compose).toContain('127.0.0.1:${REDIS_PORT:-6379}:6379');
    expect(compose).toContain('fincheck_redisdata:/data');
    expect(compose).toContain('--appendonly');
    expect(compose).toContain('noeviction');
    expect(compose).toContain('redis-cli');
    expect(compose).toContain('ping');

    const envExample = readRepoFile('api/.env.example');
    expect(envExample).toContain('STATEMENT_IMPORT_QUEUE_MODE=inline');
    expect(envExample).toContain('REDIS_URL=redis://127.0.0.1:6379');
    expect(envExample).toContain('STATEMENT_IMPORT_LLM=off');
    expect(envExample).toContain('STATEMENT_IMPORT_OLLAMA_URL=http://127.0.0.1:11434');
    expect(envExample).toContain('STATEMENT_IMPORT_OLLAMA_MODEL=');

    const workflow = readRepoFile('.github/workflows/pr-gates.yml');
    const inlineMatches = workflow.match(/STATEMENT_IMPORT_QUEUE_MODE:\s*inline/g) ?? [];
    const llmOffMatches = workflow.match(/STATEMENT_IMPORT_LLM:\s*off/g) ?? [];
    expect(inlineMatches.length).toBeGreaterThanOrEqual(2);
    expect(llmOffMatches.length).toBeGreaterThanOrEqual(2);
    expect(workflow).toContain('prisma migrate diff');
    expect(workflow).toContain('npm --prefix api test');
    expect(workflow).toContain('npm --prefix api run build');

    const playwrightConfig = readRepoFile('frontend/playwright.config.ts');
    expect(playwrightConfig).toContain("STATEMENT_IMPORT_QUEUE_MODE: 'inline'");
    expect(playwrightConfig).toContain("STATEMENT_IMPORT_LLM: 'off'");

    const adr = readRepoFile('docs/adr/0011-idempotent-statement-import-and-bullmq.md');
    for (const marker of ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'limitations', 'Outage Recovery', 'Rollback']) {
      expect(adr).toContain(marker);
    }

    const adrIndex = readRepoFile('docs/adr/README.md');
    expect(adrIndex).toContain('0011-idempotent-statement-import-and-bullmq.md');

    const roadmap = readRepoFile('docs/roadmap.md');
    expect(roadmap).toContain('ADR-0011');
  });
});
