export type StatementImportQueueMode = 'inline' | 'bullmq';
export type StatementImportLlmMode = 'off' | 'ollama';

export interface StatementImportRuntimeConfig {
  queueMode: StatementImportQueueMode;
  redisUrl: string | null;
  llmMode: StatementImportLlmMode;
  ollamaUrl: URL | null;
  ollamaModel: string | null;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(normalized);
}

export function resolveStatementImportConfig(
  envConfig: NodeJS.ProcessEnv = process.env,
): StatementImportRuntimeConfig {
  const isProd = (envConfig.NODE_ENV ?? '').trim().toLowerCase() === 'production';
  const rawQueueMode = envConfig.STATEMENT_IMPORT_QUEUE_MODE?.trim().toLowerCase();

  let queueMode: StatementImportQueueMode;
  if (!rawQueueMode) {
    queueMode = isProd ? 'bullmq' : 'inline';
  } else if (rawQueueMode === 'inline' || rawQueueMode === 'bullmq') {
    queueMode = rawQueueMode;
  } else {
    throw new Error(
      `Invalid STATEMENT_IMPORT_QUEUE_MODE "${rawQueueMode}". Expected "inline" or "bullmq".`,
    );
  }

  if (isProd && queueMode === 'inline') {
    throw new Error('STATEMENT_IMPORT_QUEUE_MODE=inline is forbidden when NODE_ENV=production.');
  }

  let redisUrl: string | null = null;
  if (queueMode === 'bullmq') {
    const rawRedisUrl = envConfig.REDIS_URL?.trim();
    if (!rawRedisUrl) {
      throw new Error('REDIS_URL is required when STATEMENT_IMPORT_QUEUE_MODE=bullmq.');
    }
    let parsed: URL;
    try {
      parsed = new URL(rawRedisUrl);
    } catch {
      throw new Error('REDIS_URL must be a valid redis:// or rediss:// URL.');
    }
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      throw new Error('REDIS_URL must use redis:// or rediss:// protocol.');
    }
    redisUrl = rawRedisUrl;
  }

  const rawLlmMode = envConfig.STATEMENT_IMPORT_LLM?.trim().toLowerCase();
  let llmMode: StatementImportLlmMode;
  if (!rawLlmMode || rawLlmMode === 'off') {
    llmMode = 'off';
  } else if (rawLlmMode === 'ollama') {
    llmMode = 'ollama';
  } else {
    throw new Error(
      `Invalid STATEMENT_IMPORT_LLM "${rawLlmMode}". Expected "off" or "ollama".`,
    );
  }

  let ollamaUrl: URL | null = null;
  let ollamaModel: string | null = null;

  if (llmMode === 'ollama') {
    const rawUrl = envConfig.STATEMENT_IMPORT_OLLAMA_URL?.trim() || 'http://127.0.0.1:11434';
    const rawModel = envConfig.STATEMENT_IMPORT_OLLAMA_MODEL?.trim() || '';
    if (!rawModel) {
      throw new Error(
        'STATEMENT_IMPORT_OLLAMA_MODEL is required when STATEMENT_IMPORT_LLM=ollama.',
      );
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('STATEMENT_IMPORT_OLLAMA_URL must be a valid loopback HTTP(S) URL.');
    }

    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password ||
      !isLoopbackHostname(parsed.hostname)
    ) {
      throw new Error(
        'STATEMENT_IMPORT_OLLAMA_URL must target a loopback host (127.0.0.1, localhost, or ::1) without credentials.',
      );
    }

    ollamaUrl = new URL('/api/chat', parsed);
    ollamaModel = rawModel;
  }

  return {
    queueMode,
    redisUrl,
    llmMode,
    ollamaUrl,
    ollamaModel,
  };
}
