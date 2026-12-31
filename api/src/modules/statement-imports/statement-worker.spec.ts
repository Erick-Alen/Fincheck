import { describe, expect, it, vi } from 'vitest';
import {
  BullMqStatementImportQueue,
  STATEMENT_IMPORT_QUEUE_NAME,
  STATEMENT_IMPORT_WORKER_CONCURRENCY,
  type BullMqFactories,
  type StatementImportJobPayload,
} from './statement-import.queue';

describe('statement-worker', () => {
  it('handles redelivery and shutdown', async () => {
    let capturedProcessor: ((job: { data: StatementImportJobPayload }) => Promise<void>) | undefined;
    const workerClose = vi.fn().mockResolvedValue(undefined);
    const queueClose = vi.fn().mockResolvedValue(undefined);
    const quit = vi.fn().mockResolvedValue('OK');

    const factories: BullMqFactories = {
      createConnection: vi.fn(() => ({ quit })),
      createQueue: vi.fn(() => ({ add: vi.fn(), close: queueClose })),
      createWorker: vi.fn((_name, processor) => {
        capturedProcessor = processor;
        return { on: vi.fn(), close: workerClose };
      }),
    };

    const states = new Map<string, 'MISSING' | 'LIVE_PROCESSING' | 'COMMITTED' | 'FAILED'>([
      ['33333333-3333-4333-8333-333333333331', 'MISSING'],
      ['33333333-3333-4333-8333-333333333332', 'LIVE_PROCESSING'],
      ['33333333-3333-4333-8333-333333333333', 'COMMITTED'],
      ['33333333-3333-4333-8333-333333333334', 'FAILED'],
    ]);
    const mutations = vi.fn();
    const delegated: string[] = [];

    const sharedProcessor = async (batchId: string) => {
      delegated.push(batchId);
      const state = states.get(batchId);
      if (!state || state === 'MISSING' || state === 'LIVE_PROCESSING' || state === 'COMMITTED' || state === 'FAILED') {
        return;
      }
      mutations(batchId);
    };

    const queue = new BullMqStatementImportQueue(
      'redis://127.0.0.1:6379',
      sharedProcessor,
      { factories },
    );

    expect(factories.createWorker).toHaveBeenCalledWith(
      STATEMENT_IMPORT_QUEUE_NAME,
      expect.any(Function),
      expect.objectContaining({ concurrency: STATEMENT_IMPORT_WORKER_CONCURRENCY }),
    );
    expect(STATEMENT_IMPORT_WORKER_CONCURRENCY).toBe(2);
    expect(capturedProcessor).toBeDefined();

    for (const batchId of states.keys()) {
      await capturedProcessor!({ data: { batchId } });
    }

    expect(delegated).toEqual(Array.from(states.keys()));
    expect(mutations).not.toHaveBeenCalled();

    await queue.close();
    expect(workerClose).toHaveBeenCalledTimes(1);
    expect(queueClose).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledTimes(2);
  });
});
