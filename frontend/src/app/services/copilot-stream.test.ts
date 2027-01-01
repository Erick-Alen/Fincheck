import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  consumeSseResponse,
  CopilotStreamHttpError,
  CopilotStreamProtocolError,
  streamCopilotTurn,
} from './copilotStream';
import { expenseChatService } from './expenseChatService';
import { httpClient, setUnauthorizedHandler } from './httpClient';
import { clearAccessToken, getAccessToken, setAccessToken } from './tokenStore';

function makeStreamResponse(chunks: Uint8Array[], status = 200, contentType = 'text/event-stream; charset=utf-8') {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': contentType },
  });
}

describe('Copilot SSE stream client (S4)', () => {
  beforeEach(() => {
    clearAccessToken();
    setUnauthorizedHandler(undefined);
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearAccessToken();
    setUnauthorizedHandler(undefined);
  });

  it('shares memory refresh (C29)', async () => {
    setAccessToken('expired-token');
    let refreshCalls = 0;

    const originalAdapter = httpClient.defaults.adapter;
    httpClient.defaults.adapter = async config => {
      if (config.url === '/auth/refresh') {
        refreshCalls += 1;
        expect(config.withCredentials).toBe(true);
        expect(config.headers?.['X-Fincheck-CSRF']).toBe('1');
        await new Promise(r => setTimeout(r, 15));
        return {
          data: { accessToken: 'fresh-token' },
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        };
      }
      if (config.headers?.['Authorization'] === 'Bearer expired-token') {
        throw Object.assign(new Error('401'), {
          isAxiosError: true,
          config,
          response: { status: 401, data: {} },
        });
      }
      return {
        data: { ok: true },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      };
    };

    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      fetchCalls.push({ url: String(input), init });
      const auth = (init?.headers as Record<string, string>)?.['Authorization'];
      if (auth === 'Bearer expired-token') {
        return new Response(JSON.stringify({ message: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const enc = new TextEncoder();
      return makeStreamResponse([
        enc.encode('event: delta\ndata: {"text":"Preparing…"}\n\n'),
        enc.encode('event: done\ndata: {"sessionId":"s1","revision":1,"reply":{"kind":"notice","message":"ok"}}\n\n'),
      ]);
    });

    try {
      const [axiosRes, streamRes] = await Promise.all([
        httpClient.get('/users/me'),
        streamCopilotTurn({
          sessionId: 's1',
          expectedRevision: 0,
          message: 'Saldo',
        }),
      ]);

      expect(axiosRes.data).toEqual({ ok: true });
      expect(streamRes.revision).toBe(1);
      expect(refreshCalls).toBe(1);
      expect(fetchCalls).toHaveLength(2);
      expect(fetchCalls[0].url).toContain('/transaction-chat/stream');
      expect(fetchCalls[0].url).not.toContain('expired-token');
      expect(fetchCalls[0].init?.redirect).toBe('error');
      expect(fetchCalls[0].init?.credentials).toBe('omit');
      expect(localStorage.length).toBe(0);
      expect(sessionStorage.length).toBe(0);
    } finally {
      httpClient.defaults.adapter = originalAdapter;
      fetchSpy.mockRestore();
    }
  });

  it('limits recovery (C30)', async () => {
    // 1. Second 401 stops retrying and invokes unauthorizedHandler
    setAccessToken('tok-1');
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);

    const originalAdapter = httpClient.defaults.adapter;
    httpClient.defaults.adapter = async config => {
      if (config.url === '/auth/refresh') {
        return {
          data: { accessToken: 'tok-2' },
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        };
      }
      throw new Error('unexpected axios call');
    };

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 }),
    );

    try {
      await expect(
        streamCopilotTurn({ sessionId: 's1', expectedRevision: 0, message: 'Saldo' }),
      ).rejects.toBeInstanceOf(CopilotStreamHttpError);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
      expect(getAccessToken()).toBeNull();

      // 2. Logout during refresh never restores the token
      setAccessToken('tok-a');
      let resolveRefresh!: () => void;
      httpClient.defaults.adapter = async config => {
        if (config.url === '/auth/refresh') {
          await new Promise<void>(r => {
            resolveRefresh = r;
          });
          return {
            data: { accessToken: 'tok-late' },
            status: 200,
            statusText: 'OK',
            headers: {},
            config,
          };
        }
        throw new Error('unexpected');
      };

      const pendingStream = streamCopilotTurn({
        sessionId: 's1',
        expectedRevision: 0,
        message: 'Saldo',
      });
      await new Promise(r => setTimeout(r, 10));
      clearAccessToken(); // logout while refresh is in flight
      resolveRefresh();

      await expect(pendingStream).rejects.toThrow();
      expect(getAccessToken()).toBeNull();

      // 3. 403 and 429 trigger zero fallback POSTs
      setAccessToken('tok-ok');
      const postSpy = vi.spyOn(httpClient, 'post');
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 'ACCOUNT_PENDING_DELETION' }), { status: 403 }),
      );
      await expect(
        expenseChatService.prepareInSession({
          sessionId: 's1',
          expectedRevision: 0,
          message: 'Saldo',
        }),
      ).rejects.toMatchObject({ status: 403 });
      expect(postSpy).not.toHaveBeenCalled();

      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Rate limited' }), { status: 429 }),
      );
      await expect(
        expenseChatService.prepareInSession({
          sessionId: 's1',
          expectedRevision: 0,
          message: 'Saldo',
        }),
      ).rejects.toMatchObject({ status: 429 });
      expect(postSpy).not.toHaveBeenCalled();
    } finally {
      httpClient.defaults.adapter = originalAdapter;
      fetchSpy.mockRestore();
    }
  });

  it('decodes split frames (C31)', async () => {
    // Feed accented UTF-8 split at every single byte, mixed LF/CRLF, coalesced frames, escaped newlines
    const raw =
      'event: delta\r\ndata: {"text":"Preparando ação…"}\r\n\r\n' +
      'event: done\ndata: {"sessionId":"s1","revision":1,"reply":{"kind":"notice","message":"Café\\nAção concluída"}}\n\n';
    const bytes = new TextEncoder().encode(raw);
    const singleByteChunks = Array.from(bytes, b => new Uint8Array([b]));

    const deltas: string[] = [];
    const result = await consumeSseResponse(
      makeStreamResponse(singleByteChunks),
      { onDelta: text => deltas.push(text) },
    );

    expect(deltas).toEqual(['Preparando ação…']);
    expect(result.revision).toBe(1);
    expect(result.reply).toEqual({
      kind: 'notice',
      message: 'Café\nAção concluída',
    });

    // Malformed JSON rejected
    await expect(
      consumeSseResponse(
        makeStreamResponse([new TextEncoder().encode('event: delta\ndata: {bad json\n\n')]),
        {},
      ),
    ).rejects.toBeInstanceOf(CopilotStreamProtocolError);

    // Truncated EOF without terminal done/error rejected
    await expect(
      consumeSseResponse(
        makeStreamResponse([new TextEncoder().encode('event: delta\ndata: {"text":"Preparing…"}\n\n')]),
        {},
      ),
    ).rejects.toBeInstanceOf(CopilotStreamProtocolError);

    // Unterminated done frame at EOF (missing \n\n delimiter) must be rejected
    await expect(
      consumeSseResponse(
        makeStreamResponse([
          new TextEncoder().encode(
            'event: done\ndata: {"sessionId":"s1","revision":1,"reply":{"kind":"notice","message":"ok"}}',
          ),
        ]),
        {},
      ),
    ).rejects.toMatchObject({ name: 'CopilotStreamProtocolError', code: 'INTERRUPTED' });

    // Invalid insight.card shape rejected
    await expect(
      consumeSseResponse(
        makeStreamResponse([
          new TextEncoder().encode(
            'event: insight\ndata: {"card":{"kind":"budget","month":"2026-12"}}\n\n',
          ),
        ]),
        {},
      ),
    ).rejects.toMatchObject({ name: 'CopilotStreamProtocolError', code: 'MALFORMED_FRAME' });

    // Invalid done.reply shape rejected
    await expect(
      consumeSseResponse(
        makeStreamResponse([
          new TextEncoder().encode(
            'event: done\ndata: {"sessionId":"s1","revision":1,"reply":{"kind":"unknown_kind"}}\n\n',
          ),
        ]),
        {},
      ),
    ).rejects.toMatchObject({ name: 'CopilotStreamProtocolError', code: 'MALFORMED_FRAME' });
  });
});
