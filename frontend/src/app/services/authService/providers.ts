import { httpClient } from '../httpClient';

export type OAuthProviderSlug = 'google' | 'microsoft';

export interface AuthProvidersResponse {
  oauth: OAuthProviderSlug[];
  emailOtp: boolean;
}

export async function getProviders(): Promise<AuthProvidersResponse> {
  const { data } = await httpClient.get<AuthProvidersResponse>('/auth/providers');
  return data;
}

export async function startOAuth(provider: OAuthProviderSlug, redirectUri: string) {
  const { data } = await httpClient.get<{ authorizationUrl: string }>(
    `/auth/oauth/${provider}/start`,
    { params: { redirectUri }, withCredentials: true },
  );
  return data;
}

export async function completeOAuth(
  provider: OAuthProviderSlug,
  body: { code: string; state: string; redirectUri: string },
) {
  const { data } = await httpClient.post<{ accessToken: string }>(
    `/auth/oauth/${provider}/callback`,
    body,
    { withCredentials: true },
  );
  return data;
}

export async function startOAuthLink(provider: OAuthProviderSlug, redirectUri: string) {
  const { data } = await httpClient.get<{ authorizationUrl: string }>(
    `/auth/oauth/${provider}/link/start`,
    { params: { redirectUri }, withCredentials: true },
  );
  return data;
}

export async function completeOAuthLink(
  provider: OAuthProviderSlug,
  body: { code: string; state: string; redirectUri: string },
) {
  const { data } = await httpClient.post<{ linked: boolean; provider: OAuthProviderSlug }>(
    `/auth/oauth/${provider}/link/callback`,
    body,
    { withCredentials: true },
  );
  return data;
}

export async function requestEmailOtp(body: { email: string }) {
  const { data } = await httpClient.post<{ message: string }>('/auth/otp/request', body);
  return data;
}

export async function verifyEmailOtp(body: { email: string; code: string }) {
  const { data } = await httpClient.post<{ accessToken: string }>('/auth/otp/verify', body, {
    withCredentials: true,
  });
  return data;
}
