import { AxiosError, AxiosHeaders, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { httpClient, setUnauthorizedHandler } from './httpClient';
import { clearAccessToken, getAccessToken, setAccessToken } from './tokenStore';

function okResponse(config: InternalAxiosRequestConfig, data: unknown) {
  return {
    data,
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
  };
}

function errorResponse(config: InternalAxiosRequestConfig, status: number, data: unknown) {
  return new AxiosError(
    `Request failed with status ${status}`,
    AxiosError.ERR_BAD_REQUEST,
    config,
    undefined,
    {
      data,
      status,
      statusText: 'Error',
      headers: {},
      config,
    },
  );
}

describe('httpClient single-flight refresh & 401 retry', () => {
  let originalAdapter: typeof httpClient.defaults.adapter;

  beforeEach(() => {
    originalAdapter = httpClient.defaults.adapter;
    clearAccessToken();
    setUnauthorizedHandler(undefined);
  });

  afterEach(() => {
    httpClient.defaults.adapter = originalAdapter;
    clearAccessToken();
    setUnauthorizedHandler(undefined);
  });

  it('coalesces concurrent 401s into a single POST /auth/refresh and replays each request once', async () => {
    setAccessToken('expired-token');
    let refreshCalls = 0;
    const seenAuthHeaders: Record<string, string[]> = {};

    const adapter: AxiosAdapter = async config => {
      const url = config.url ?? '';
      if (url === '/auth/refresh') {
        refreshCalls += 1;
        expect(config.withCredentials).toBe(true);
        const headers = AxiosHeaders.from(config.headers);
        expect(headers.get('X-Fincheck-CSRF')).toBe('1');
        await new Promise(resolve => setTimeout(resolve, 20));
        return okResponse(config, { accessToken: 'fresh-token' });
      }

      const headers = AxiosHeaders.from(config.headers);
      const authHeader = String(headers.get('Authorization') ?? '');
      seenAuthHeaders[url] = [...(seenAuthHeaders[url] ?? []), authHeader];

      if (authHeader === 'Bearer expired-token') {
        throw errorResponse(config, 401, { message: 'Invalid access token' });
      }

      return okResponse(config, { url, ok: true });
    };
    httpClient.defaults.adapter = adapter;

    const [accountsRes, txRes] = await Promise.all([
      httpClient.get('/bank-accounts'),
      httpClient.get('/transactions'),
    ]);

    expect(refreshCalls).toBe(1);
    expect(getAccessToken()).toBe('fresh-token');
    expect(accountsRes.data).toEqual({ url: '/bank-accounts', ok: true });
    expect(txRes.data).toEqual({ url: '/transactions', ok: true });
    expect(seenAuthHeaders['/bank-accounts']).toEqual([
      'Bearer expired-token',
      'Bearer fresh-token',
    ]);
    expect(seenAuthHeaders['/transactions']).toEqual([
      'Bearer expired-token',
      'Bearer fresh-token',
    ]);
  });

  it('invokes unauthorizedHandler once and clears token when refresh fails', async () => {
    setAccessToken('stale-token');
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);
    let refreshCalls = 0;

    const adapter: AxiosAdapter = async config => {
      if (config.url === '/auth/refresh') {
        refreshCalls += 1;
        await new Promise(resolve => setTimeout(resolve, 15));
        throw errorResponse(config, 401, { message: 'Invalid or expired refresh token.' });
      }
      throw errorResponse(config, 401, { message: 'Invalid access token' });
    };
    httpClient.defaults.adapter = adapter;

    const results = await Promise.allSettled([
      httpClient.get('/bank-accounts'),
      httpClient.get('/transactions'),
    ]);

    expect(results.every(r => r.status === 'rejected')).toBe(true);
    expect(refreshCalls).toBe(1);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(getAccessToken()).toBeNull();
  });

  it('does not trigger /auth/refresh on 401 from /auth/signin', async () => {
    setAccessToken('some-token');
    let refreshCalls = 0;

    const adapter: AxiosAdapter = async config => {
      if (config.url === '/auth/refresh') {
        refreshCalls += 1;
        return okResponse(config, { accessToken: 'should-not-run' });
      }
      throw errorResponse(config, 401, { message: 'Invalid Credentials' });
    };
    httpClient.defaults.adapter = adapter;

    await expect(
      httpClient.post('/auth/signin', { email: 'a@b.com', password: 'wrong' }),
    ).rejects.toBeDefined();
    expect(refreshCalls).toBe(0);
  });

  it('does not clear session when retried request fails with 403 after a successful refresh', async () => {
    setAccessToken('expired-token');
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);

    const adapter: AxiosAdapter = async config => {
      if (config.url === '/auth/refresh') {
        return okResponse(config, { accessToken: 'fresh-token' });
      }
      if (config.headers?.['Authorization'] === 'Bearer fresh-token') {
        throw errorResponse(config, 403, { code: 'ACCOUNT_PENDING_DELETION' });
      }
      throw errorResponse(config, 401, { message: 'Invalid access token' });
    };
    httpClient.defaults.adapter = adapter;

    await expect(httpClient.post('/transactions', {})).rejects.toBeDefined();
    expect(getAccessToken()).toBe('fresh-token');
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('reuses updated in-memory token instead of refreshing twice on late 401', async () => {
    setAccessToken('old-token');
    let refreshCalls = 0;

    const adapter: AxiosAdapter = async config => {
      if (config.url === '/auth/refresh') {
        refreshCalls += 1;
        return okResponse(config, { accessToken: 'newer-token' });
      }
      if (config.headers?.['Authorization'] === 'Bearer newer-token') {
        return okResponse(config, { ok: true });
      }
      throw errorResponse(config, 401, { message: 'Expired' });
    };
    httpClient.defaults.adapter = adapter;

    await httpClient.get('/bank-accounts');
    expect(refreshCalls).toBe(1);

    // Simulate a late 401 whose original request carried old-token
    await expect(
      httpClient.get('/categories', { headers: { Authorization: 'Bearer old-token' } }),
    ).resolves.toMatchObject({ data: { ok: true } });
    expect(refreshCalls).toBe(1);
  });
});
