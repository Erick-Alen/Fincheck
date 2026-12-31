import { Logger } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { resolveStatementImportConfig } from './statement-import.config';
import {
  BullMqStatementImportQueue,
  InlineStatementImportQueue,
  STATEMENT_IMPORT_QUEUE_NAME,
  createStatementImportQueue,
  type BullMqFactories,
} from './statement-import.queue';

describe('statement-queue', () => {
  it('selects explicit runtime', async () => {
    // Non-production defaults to inline and LLM off
    const nonProdDefault = resolveStatementImportConfig({ NODE_ENV: 'development' });
    expect(nonProdDefault.queueMode).toBe('inline');
    expect(nonProdDefault.redisUrl).toBeNull();
    expect(nonProdDefault.llmMode).toBe('off');

    // Production defaults to bullmq and requires REDIS_URL
    expect(() => resolveStatementImportConfig({ NODE_ENV: 'production' })).toThrow(/REDIS_URL/);
    const prodDefault = resolveStatementImportConfig({
      NODE_ENV: 'production',
      REDIS_URL: 'redis://127.0.0.1:6379',
    });
    expect(prodDefault.queueMode).toBe('bullmq');
    expect(prodDefault.redisUrl).toBe('redis://127.0.0.1:6379');
    expect(prodDefault.llmMode).toBe('off');

    // Invalid mode, production inline, and bullmq without REDIS_URL fail configuration
    expect(() =>
      resolveStatementImportConfig({ STATEMENT_IMPORT_QUEUE_MODE: 'sqs' }),
    ).toThrow(/Invalid STATEMENT_IMPORT_QUEUE_MODE/);
    expect(() =>
      resolveStatementImportConfig({
        NODE_ENV: 'production',
        STATEMENT_IMPORT_QUEUE_MODE: 'inline',
      }),
    ).toThrow(/forbidden/);
    expect(() =>
      resolveStatementImportConfig({
        NODE_ENV: 'test',
        STATEMENT_IMPORT_QUEUE_MODE: 'bullmq',
      }),
    ).toThrow(/REDIS_URL/);

    // Inline mode constructs zero Redis clients and dispatches deferred processing
    const createConnection = vi.fn();
    const processed: string[] = [];
    const queue = createStatementImportQueue(
      nonProdDefault,
      async batchId => {
        processed.push(batchId);
      },
      {
        factories: {
          createConnection,
          createQueue: vi.fn(),
          createWorker: vi.fn(),
        },
      },
    );
    expect(queue).toBeInstanceOf(InlineStatementImportQueue);
    expect(createConnection).not.toHaveBeenCalled();

    const batchId = '11111111-1111-4111-8111-111111111111';
    await queue.enqueue(batchId);
    // Deferred (not synchronous)
    expect(processed).toEqual([]);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(processed).toEqual([batchId]);
    await queue.close();
  });

  it('publishes only batch ids', async () => {
    const add = vi.fn().mockResolvedValue({ id: 'job-1' });
    const queueClose = vi.fn().mockResolvedValue(undefined);
    const workerClose = vi.fn().mockResolvedValue(undefined);
    const quit = vi.fn().mockResolvedValue('OK');

    const factories: BullMqFactories = {
      createConnection: vi.fn(() => ({ quit })),
      createQueue: vi.fn(() => ({ add, close: queueClose })),
      createWorker: vi.fn(() => ({ on: vi.fn(), close: workerClose })),
    };

    const queue = new BullMqStatementImportQueue(
      'redis://user:secret-pass@127.0.0.1:6379',
      async () => undefined,
      { factories },
    );

    const batchId = '22222222-2222-4222-8222-222222222222';
    await queue.enqueue(batchId);

    expect(factories.createQueue).toHaveBeenCalledWith(
      STATEMENT_IMPORT_QUEUE_NAME,
      expect.objectContaining({ connection: expect.anything() }),
    );
    expect(add).toHaveBeenCalledWith(
      'process-statement',
      { batchId },
      { jobId: batchId, removeOnComplete: true, removeOnFail: true },
    );
    // Payload keys are strictly { batchId }
    const [, payload] = add.mock.calls[0];
    expect(Object.keys(payload)).toEqual(['batchId']);

    // Sanitized enqueue failure leaves batch PENDING without throwing or leaking secrets
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    add.mockRejectedValueOnce(new Error('ECONNREFUSED redis://user:secret-pass@127.0.0.1:6379'));
    await expect(queue.enqueue(batchId)).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0][0])).not.toContain('secret-pass');
    warnSpy.mockRestore();

    // Shutdown closes worker, queue, and Redis connections
    await queue.close();
    expect(workerClose).toHaveBeenCalledTimes(1);
    expect(queueClose).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledTimes(2);
  });
});
