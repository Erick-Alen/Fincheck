import { httpClient, notifyUnauthorized, refreshAccessToken } from './httpClient';
import { getAccessToken, getAuthEpoch } from './tokenStore';
import type {
  ChatReply,
  CopilotInsightCard,
  PrepareExpenseInput,
  SessionTurnResult,
} from './expenseChatService';

export type StreamErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'STALE_SESSION'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'MODEL_UNAVAILABLE'
  | 'INTERNAL';

export type CopilotStreamEvent =
  | { event: 'delta'; data: { text: string } }
  | { event: 'insight'; data: { card: CopilotInsightCard } }
  | { event: 'proposal'; data: { proposalIds: string[] } }
  | { event: 'done'; data: SessionTurnResult }
  | { event: 'error'; data: { code: StreamErrorCode } };

export class CopilotStreamHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code?: string,
    message?: string,
  ) {
    super(message ?? `Stream request failed with status ${status}`);
    this.name = 'CopilotStreamHttpError';
  }
}

export class CopilotStreamProtocolError extends Error {
  constructor(
    public readonly code: StreamErrorCode | 'INTERRUPTED' | 'MALFORMED_FRAME',
    message: string,
  ) {
    super(message);
    this.name = 'CopilotStreamProtocolError';
  }
}

const VALID_ERROR_CODES = new Set<StreamErrorCode>([
  'INVALID_INPUT',
  'NOT_FOUND',
  'STALE_SESSION',
  'RATE_LIMITED',
  'TIMEOUT',
  'MODEL_UNAVAILABLE',
  'INTERNAL',
]);

export function isStreamingSupported(): boolean {
  return (
    typeof fetch === 'function' &&
    typeof ReadableStream !== 'undefined' &&
    typeof TextDecoder !== 'undefined'
  );
}

function buildStreamUrl(): string {
  const base = (httpClient.defaults.baseURL || import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');
  return `${base}/transaction-chat/stream`;
}

export function parseSseFrame(rawFrame: string): CopilotStreamEvent {
  const lines = rawFrame.split(/\r?\n/);
  let eventName = '';
  const dataLines: string[] = [];

  for (const line of lines) {
    if (line === '' || line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    } else {
      throw new CopilotStreamProtocolError('MALFORMED_FRAME', 'Unexpected SSE field.');
    }
  }

  if (!eventName || dataLines.length !== 1) {
    throw new CopilotStreamProtocolError('MALFORMED_FRAME', 'Invalid SSE frame structure.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(dataLines[0]);
  } catch {
    throw new CopilotStreamProtocolError('MALFORMED_FRAME', 'Malformed SSE JSON payload.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CopilotStreamProtocolError('MALFORMED_FRAME', 'SSE payload must be a JSON object.');
  }
  const obj = parsed as Record<string, unknown>;

  switch (eventName) {
    case 'delta':
      if (typeof obj.text !== 'string') {
        throw new CopilotStreamProtocolError('MALFORMED_FRAME', 'Invalid delta payload.');
      }
      return { event: 'delta', data: { text: obj.text } };
    case 'insight':
      if (!obj.card || typeof obj.card !== 'object') {
        throw new CopilotStreamProtocolError('MALFORMED_FRAME', 'Invalid insight payload.');
      }
      return { event: 'insight', data: { card: obj.card as CopilotInsightCard } };
    case 'proposal':
      if (!Array.isArray(obj.proposalIds) || !obj.proposalIds.every(id => typeof id === 'string')) {
        throw new CopilotStreamProtocolError('MALFORMED_FRAME', 'Invalid proposal payload.');
      }
      return { event: 'proposal', data: { proposalIds: obj.proposalIds as string[] } };
    case 'done':
      if (
        typeof obj.sessionId !== 'string' ||
        typeof obj.revision !== 'number' ||
        !obj.reply ||
        typeof obj.reply !== 'object'
      ) {
        throw new CopilotStreamProtocolError('MALFORMED_FRAME', 'Invalid done payload.');
      }
      return {
        event: 'done',
        data: {
          sessionId: obj.sessionId,
          revision: obj.revision,
          reply: obj.reply as ChatReply,
        },
      };
    case 'error':
      if (typeof obj.code !== 'string' || !VALID_ERROR_CODES.has(obj.code as StreamErrorCode)) {
        throw new CopilotStreamProtocolError('MALFORMED_FRAME', 'Invalid error payload.');
      }
      return { event: 'error', data: { code: obj.code as StreamErrorCode } };
    default:
      throw new CopilotStreamProtocolError('MALFORMED_FRAME', `Unknown SSE event: ${eventName}`);
  }
}

export interface StreamCopilotCallbacks {
  onDelta?: (text: string) => void;
  onInsight?: (card: CopilotInsightCard) => void;
  onProposal?: (proposalIds: string[]) => void;
}

export async function consumeSseResponse(
  response: Response,
  callbacks: StreamCopilotCallbacks,
  signal?: AbortSignal,
  epochAtStart?: number,
): Promise<SessionTurnResult> {
  if (!response.body) {
    throw new CopilotStreamProtocolError('INTERRUPTED', 'Empty stream body.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let doneResult: SessionTurnResult | undefined;

  const isStale = () =>
    Boolean(signal?.aborted) ||
    (epochAtStart !== undefined && getAuthEpoch() !== epochAtStart);

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    for (;;) {
      if (isStale()) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const { value, done } = await reader.read();
      if (isStale()) {
        throw new DOMException('Aborted', 'AbortError');
      }
      if (done) {
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? '';

      for (const part of parts) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const frame = parseSseFrame(trimmed);
        if (isStale()) {
          throw new DOMException('Aborted', 'AbortError');
        }
        if (frame.event === 'delta') {
          callbacks.onDelta?.(frame.data.text);
        } else if (frame.event === 'insight') {
          callbacks.onInsight?.(frame.data.card);
        } else if (frame.event === 'proposal') {
          callbacks.onProposal?.(frame.data.proposalIds);
        } else if (frame.event === 'error') {
          throw new CopilotStreamProtocolError(
            frame.data.code,
            `Stream terminated with ${frame.data.code}`,
          );
        } else if (frame.event === 'done') {
          doneResult = frame.data;
        }
      }
    }

    if (buffer.trim()) {
      const frame = parseSseFrame(buffer.trim());
      if (frame.event === 'done') {
        doneResult = frame.data;
      } else if (frame.event === 'error') {
        throw new CopilotStreamProtocolError(
          frame.data.code,
          `Stream terminated with ${frame.data.code}`,
        );
      } else {
        throw new CopilotStreamProtocolError('INTERRUPTED', 'Truncated SSE stream.');
      }
    }

    if (!doneResult) {
      throw new CopilotStreamProtocolError('INTERRUPTED', 'Stream ended without terminal done event.');
    }

    return doneResult;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

export async function streamCopilotTurn(
  input: PrepareExpenseInput & { sessionId: string; expectedRevision: number },
  callbacks: StreamCopilotCallbacks = {},
  signal?: AbortSignal,
): Promise<SessionTurnResult> {
  const epochAtStart = getAuthEpoch();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const payload = JSON.stringify({ ...input, timeZone });
  const url = buildStreamUrl();

  const dispatchFetch = async (token: string | null): Promise<Response> => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    return fetch(url, {
      method: 'POST',
      headers,
      body: payload,
      redirect: 'error',
      credentials: 'omit',
      signal,
    });
  };

  let sentToken = getAccessToken();
  let response = await dispatchFetch(sentToken);

  if (response.status === 401 && sentToken !== null && getAuthEpoch() === epochAtStart) {
    const currentToken = getAccessToken();
    let nextToken: string;
    if (currentToken && currentToken !== sentToken) {
      nextToken = currentToken;
    } else {
      try {
        nextToken = await refreshAccessToken();
      } catch {
        if (getAuthEpoch() === epochAtStart) {
          notifyUnauthorized();
        }
        throw new CopilotStreamHttpError(401, 'UNAUTHORIZED', 'Session expired.');
      }
    }

    if (getAuthEpoch() !== epochAtStart || signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    sentToken = nextToken;
    response = await dispatchFetch(nextToken);
    if (response.status === 401) {
      if (getAuthEpoch() === epochAtStart) {
        notifyUnauthorized();
      }
      throw new CopilotStreamHttpError(401, 'UNAUTHORIZED', 'Session expired.');
    }
  }

  if (!response.ok) {
    let errorCode: string | undefined;
    let errorMessage: string | undefined;
    try {
      const errBody = (await response.json()) as { code?: string; message?: string };
      errorCode = errBody.code;
      errorMessage = typeof errBody.message === 'string' ? errBody.message : undefined;
    } catch {
      // Ignore non-JSON error body
    }
    throw new CopilotStreamHttpError(response.status, errorCode, errorMessage);
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('text/event-stream')) {
    throw new CopilotStreamProtocolError('MALFORMED_FRAME', 'Expected text/event-stream response.');
  }

  return consumeSseResponse(response, callbacks, signal, epochAtStart);
}
