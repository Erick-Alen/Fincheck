import { Logger } from '@nestjs/common';
import type { StatementImportQueueMode, StatementImportRuntimeConfig } from './statement-import.config';

export const STATEMENT_IMPORT_QUEUE_NAME = 'statement-import';
export const STATEMENT_IMPORT_WORKER_CONCURRENCY = 2;

export interface StatementImportJobPayload {
  batchId: string;
}

export interface StatementImportQueuePort {
  readonly mode: StatementImportQueueMode;
  enqueue(batchId: string): Promise<void>;
  close(): Promise<void>;
}

export type StatementBatchHandler = (batchId: string) => Promise<void>;

export interface BullMqQueueLike {
  add(
    name: string,
    data: StatementImportJobPayload,
    opts?: { jobId?: string; removeOnComplete?: boolean; removeOnFail?: boolean },
  ): Promise<unknown>;
  close(): Promise<void>;
}

export interface BullMqWorkerLike {
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  close(): Promise<void>;
}

export interface RedisConnectionLike {
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

export interface BullMqFactories {
  createConnection(redisUrl: string, role?: 'queue' | 'worker'): RedisConnectionLike;
  createQueue(name: string, options: { connection: unknown }): BullMqQueueLike;
  createWorker(
    name: string,
    processor: (job: { data: StatementImportJobPayload }) => Promise<void>,
    options: { connection: unknown; concurrency: number },
  ): BullMqWorkerLike;
}

const ENQUEUE_DEADLINE_MS = 1_500;

function defaultBullMqFactories(): BullMqFactories {
  // Lazy require so inline mode constructs zero Redis or BullMQ sockets/clients.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const IORedis = require('ioredis');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Queue, Worker } = require('bullmq');

  return {
    createConnection(redisUrl: string, role: 'queue' | 'worker' = 'worker') {
      if (role === 'queue') {
        return new IORedis(redisUrl, {
          maxRetriesPerRequest: 1,
          enableOfflineQueue: false,
          enableReadyCheck: false,
          connectTimeout: ENQUEUE_DEADLINE_MS,
        });
      }
      return new IORedis(redisUrl, {
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
      });
    },
    createQueue(name: string, options: { connection: unknown }) {
      return new Queue(name, options);
    },
    createWorker(name, processor, options) {
      return new Worker(name, processor, options);
    },
  };
}

export class InlineStatementImportQueue implements StatementImportQueuePort {
  readonly mode: StatementImportQueueMode = 'inline';
  private readonly logger = new Logger(InlineStatementImportQueue.name);
  private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private closed = false;
  private paused = false;

  constructor(private readonly handler: StatementBatchHandler) {}

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  async enqueue(batchId: string): Promise<void> {
    if (this.closed || this.paused) {
      return;
    }
    const timer = setTimeout(() => {
      this.pendingTimers.delete(timer);
      if (this.closed || this.paused) {
        return;
      }
      void this.handler(batchId).catch(err => {
        this.logger.warn(
          JSON.stringify({
            event: 'statement_import_inline_dispatch_error',
            batchId,
            errorName: err instanceof Error ? err.name : 'UnknownError',
          }),
        );
      });
    }, 0);
    timer.unref?.();
    this.pendingTimers.add(timer);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.pendingTimers) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
  }
}

export class BullMqStatementImportQueue implements StatementImportQueuePort {
  readonly mode: StatementImportQueueMode = 'bullmq';
  private readonly logger = new Logger(BullMqStatementImportQueue.name);
  private readonly queueConnection: RedisConnectionLike;
  private readonly workerConnection: RedisConnectionLike | null;
  private readonly queue: BullMqQueueLike;
  private readonly worker: BullMqWorkerLike | null;

  constructor(
    redisUrl: string,
    handler: StatementBatchHandler,
    options?: {
      startWorker?: boolean;
      factories?: BullMqFactories;
    },
  ) {
    const factories = options?.factories ?? defaultBullMqFactories();
    const startWorker = options?.startWorker ?? true;

    this.queueConnection = factories.createConnection(redisUrl, 'queue');
    this.queue = factories.createQueue(STATEMENT_IMPORT_QUEUE_NAME, {
      connection: this.queueConnection,
    });

    if (startWorker) {
      this.workerConnection = factories.createConnection(redisUrl, 'worker');
      this.worker = factories.createWorker(
        STATEMENT_IMPORT_QUEUE_NAME,
        async job => {
          const batchId = job?.data?.batchId;
          if (typeof batchId === 'string' && batchId.length > 0) {
            await handler(batchId);
          }
        },
        {
          connection: this.workerConnection,
          concurrency: STATEMENT_IMPORT_WORKER_CONCURRENCY,
        },
      );
      this.worker.on?.('error', (err: unknown) => {
        this.logger.warn(
          JSON.stringify({
            event: 'statement_import_worker_error',
            errorName: err instanceof Error ? err.name : 'WorkerError',
          }),
        );
      });
    } else {
      this.workerConnection = null;
      this.worker = null;
    }
  }

  async enqueue(batchId: string, deadlineMs = ENQUEUE_DEADLINE_MS): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.queue.add(
          'process-statement',
          { batchId },
          {
            jobId: batchId,
            removeOnComplete: true,
            removeOnFail: true,
          },
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Redis enqueue deadline exceeded')), deadlineMs);
          timer.unref?.();
        }),
      ]);
    } catch (err) {
      // Redis outage leaves accepted work PENDING for recovery scan.
      // Never log REDIS_URL credentials or statement contents.
      this.logger.warn(
        JSON.stringify({
          event: 'statement_import_enqueue_failed',
          batchId,
          errorName: err instanceof Error ? err.name : 'QueueError',
        }),
      );
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  async close(): Promise<void> {
    const tasks: Array<Promise<unknown>> = [];
    if (this.worker) {
      tasks.push(this.worker.close().catch(() => undefined));
    }
    tasks.push(this.queue.close().catch(() => undefined));
    if (this.workerConnection?.quit) {
      tasks.push(this.workerConnection.quit().catch(() => undefined));
    } else {
      this.workerConnection?.disconnect?.();
    }
    if (this.queueConnection.quit) {
      tasks.push(this.queueConnection.quit().catch(() => undefined));
    } else {
      this.queueConnection.disconnect?.();
    }
    await Promise.all(tasks);
  }
}

export function createStatementImportQueue(
  config: StatementImportRuntimeConfig,
  handler: StatementBatchHandler,
  options?: {
    startWorker?: boolean;
    factories?: BullMqFactories;
  },
): StatementImportQueuePort {
  if (config.queueMode === 'inline') {
    return new InlineStatementImportQueue(handler);
  }
  if (!config.redisUrl) {
    throw new Error('REDIS_URL is required for bullmq queue mode.');
  }
  return new BullMqStatementImportQueue(config.redisUrl, handler, options);
}
